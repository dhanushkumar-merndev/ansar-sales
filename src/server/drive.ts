import "server-only";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { serverEnv } from "@/lib/env";
import {
  createFolder, createRootFolder, DriveError, getFile, startResumableUpload, trashFile, updateFile, uploadStream, versionName,
} from "@/lib/google-drive";
import { forgetObjects, getObjectStream, recordConfirmed } from "@/lib/storage";
import { PROJECT_FILE_RE } from "@/lib/storage-paths";
import { createAdminClient } from "@/lib/supabase/admin";

// Project files on Google Drive (migration 20261008006500). The user's own RLS client always authorizes
// first (folder visible, file readable); the admin client is used only afterwards, for the Drive mapping
// tables and Vault, which signed-in users can't read.

export type DriveConnection = {
  company_id: string; google_email: string; root_folder_id: string; private_folder_id: string | null; status: string;
  changes_token: string | null; connected_by: string;
};

export const CONNECTION_COLUMNS = "company_id, google_email, root_folder_id, private_folder_id, status, changes_token, connected_by";

export async function getConnection(companyId: string): Promise<DriveConnection | null> {
  const { data } = await createAdminClient().from("drive_connections")
    .select(CONNECTION_COLUMNS)
    .eq("company_id", companyId).maybeSingle();
  return data ?? null;
}

/** Active connection or null (not connected, disconnected, or waiting for a reconnect). */
export async function activeConnection(companyId: string) {
  const c = await getConnection(companyId);
  return c && c.status === "active" ? c : null;
}

/** Drive folder name of a project: "SG-2026-001 — Mr. Hari Residence". */
export const projectFolderName = (code: string, name: string) => `${code} — ${name}`.slice(0, 200);

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "12 December": the number keeps Drive's name sort in calendar order. */
export const monthFolderName = (month: number) => `${String(month).padStart(2, "0")} ${MONTHS[month - 1]}`;

/** Year and month of a project's start date, as the CRM's folder view files it. */
export function projectPeriod(startDate: string | null, createdAt?: string | null) {
  const d = (startDate ?? createdAt ?? new Date().toISOString()).slice(0, 10);
  return { year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)) };
}

type Mapping = { drive_id: string; name: string | null };

type ContainerKind = "project" | "private_project" | "folder";

async function mappingFor(kind: ContainerKind, id: string): Promise<Mapping | null> {
  const q = createAdminClient().from("drive_items").select("drive_id, name").eq("kind", kind);
  const { data } = await (kind === "folder" ? q.eq("folder_id", id) : q.eq("project_id", id)).maybeSingle();
  return data ?? null;
}

/**
 * Saves a new mapping. When another request mapped the same thing meanwhile, the Drive folder we just
 * made goes to the trash and theirs is used.
 */
async function saveMapping(companyId: string, row: { drive_id: string; kind: ContainerKind; project_id: string; folder_id?: string; name: string; parent_id?: string }) {
  const admin = createAdminClient();
  const { error } = await admin.from("drive_items").insert({ ...row, company_id: companyId, folder_id: row.folder_id ?? null });
  if (!error) return row.drive_id;
  if (error.code !== "23505") throw new Error(`drive mapping: ${error.message}`);
  await trashFile(companyId, row.drive_id).catch(() => undefined);
  const existing = await mappingFor(row.kind, row.kind === "folder" ? row.folder_id! : row.project_id);
  if (!existing) throw new Error("drive mapping: conflict without a row");
  return existing.drive_id;
}

/**
 * A year folder ("2026") or a month folder in it ("12 December") under the shared or the private root,
 * made on first use.
 */
export async function ensurePeriodFolder(conn: DriveConnection, isPrivate: boolean, year: number, month: number | null): Promise<string> {
  const admin = createAdminClient();
  const find = async () => {
    const q = admin.from("drive_period_folders").select("drive_id").eq("company_id", conn.company_id).eq("private", isPrivate).eq("year", year);
    const { data } = await (month == null ? q.is("month", null) : q.eq("month", month)).maybeSingle();
    return data?.drive_id ?? null;
  };
  const hit = await find();
  if (hit) return hit;
  const parent = month == null
    ? isPrivate ? await ensurePrivateRoot(conn) : conn.root_folder_id
    : await ensurePeriodFolder(conn, isPrivate, year, null);
  const made = await createFolder(conn.company_id, month == null ? String(year) : monthFolderName(month), parent);
  const { error } = await admin.from("drive_period_folders").insert({ drive_id: made.id, company_id: conn.company_id, private: isPrivate, year, month });
  if (!error) return made.id;
  if (error.code !== "23505") throw new Error(`drive period folder: ${error.message}`);
  // Made at the same time by another request: keep theirs.
  await trashFile(conn.company_id, made.id).catch(() => undefined);
  const again = await find();
  if (!again) throw new Error("drive period folder: conflict without a row");
  return again;
}

/** The project's Drive folder, made on first use in <root>/<year>/<month> of its start date. */
export async function ensureProjectDriveId(conn: DriveConnection, projectId: string) {
  const hit = await mappingFor("project", projectId);
  if (hit) return hit.drive_id;
  const { data: p } = await createAdminClient().from("projects").select("id, code, name, company_id, start_date, created_at").eq("id", projectId).maybeSingle();
  if (!p || p.company_id !== conn.company_id) throw new Error("project not found");
  const name = projectFolderName(p.code, p.name);
  const { year, month } = projectPeriod(p.start_date, p.created_at);
  const parent = await ensurePeriodFolder(conn, false, year, month);
  const made = await createFolder(conn.company_id, name, parent);
  return saveMapping(conn.company_id, { drive_id: made.id, kind: "project", project_id: p.id, name, parent_id: parent });
}

/**
 * The admins-only root ("<Company> — CRM private files"), next to the shared one, never under it: restricted
 * folders (Payment proofs) live there, so sharing the CRM folder or a project folder can't expose them.
 */
async function ensurePrivateRoot(conn: DriveConnection) {
  if (conn.private_folder_id) return conn.private_folder_id;
  const admin = createAdminClient();
  const { data: row } = await admin.from("drive_connections").select("private_folder_id").eq("company_id", conn.company_id).single();
  if (row?.private_folder_id) return (conn.private_folder_id = row.private_folder_id);
  const { data: company } = await admin.from("companies").select("name").eq("id", conn.company_id).single();
  const made = await createRootFolder(conn.company_id, `${company?.name ?? "CRM"} — CRM private files (admins only)`);
  const { data: won } = await admin.from("drive_connections").update({ private_folder_id: made.id })
    .eq("company_id", conn.company_id).is("private_folder_id", null).select("private_folder_id").maybeSingle();
  if (won) return (conn.private_folder_id = made.id);
  // Another request made it first: use theirs.
  await trashFile(conn.company_id, made.id).catch(() => undefined);
  const { data: again } = await admin.from("drive_connections").select("private_folder_id").eq("company_id", conn.company_id).single();
  if (!again?.private_folder_id) throw new Error("private folder missing");
  return (conn.private_folder_id = again.private_folder_id);
}

/** The project's folder under the private root, for its restricted folders. */
async function ensurePrivateProjectDriveId(conn: DriveConnection, projectId: string) {
  const hit = await mappingFor("private_project", projectId);
  if (hit) return hit.drive_id;
  const { data: p } = await createAdminClient().from("projects").select("id, code, name, company_id, start_date, created_at").eq("id", projectId).maybeSingle();
  if (!p || p.company_id !== conn.company_id) throw new Error("project not found");
  const name = projectFolderName(p.code, p.name);
  const { year, month } = projectPeriod(p.start_date, p.created_at);
  const parent = await ensurePeriodFolder(conn, true, year, month);
  const made = await createFolder(conn.company_id, name, parent);
  return saveMapping(conn.company_id, { drive_id: made.id, kind: "private_project", project_id: p.id, name, parent_id: parent });
}

/**
 * A project folder's Drive folder (its parents first), made on first use. Archived folders too. Top-level
 * restricted folders go under the private root; their subfolders follow them.
 */
export async function ensureFolderDriveId(conn: DriveConnection, folderId: string, depth = 0): Promise<string> {
  if (depth > 20) throw new Error("folder nesting too deep");
  const hit = await mappingFor("folder", folderId);
  if (hit) return hit.drive_id;
  const { data: f } = await createAdminClient().from("project_folders").select("id, project_id, parent_id, name, restricted").eq("id", folderId).maybeSingle();
  if (!f) throw new Error("folder not found");
  const parent = f.parent_id
    ? await ensureFolderDriveId(conn, f.parent_id, depth + 1)
    : f.restricted ? await ensurePrivateProjectDriveId(conn, f.project_id) : await ensureProjectDriveId(conn, f.project_id);
  const made = await createFolder(conn.company_id, f.name, parent);
  return saveMapping(conn.company_id, { drive_id: made.id, kind: "folder", project_id: f.project_id, folder_id: f.id, name: f.name });
}

/** Drive ids of the given storage paths that are on Drive (others are on Tigris). */
export async function driveIdsFor(paths: string[]) {
  const out = new Map<string, string>();
  for (let i = 0; i < paths.length; i += 200) {
    const { data } = await createAdminClient().from("drive_items").select("drive_id, storage_path")
      .eq("kind", "file").in("storage_path", paths.slice(i, i + 200));
    for (const r of data ?? []) if (r.storage_path) out.set(r.storage_path, r.drive_id);
  }
  return out;
}

export async function driveFileFor(path: string) {
  const { data } = await createAdminClient().from("drive_items").select("drive_id, company_id").eq("kind", "file").eq("storage_path", path).maybeSingle();
  return data ?? null;
}

// ---------------------------------------------------------------------------
// Uploads (browser → Drive directly)
// ---------------------------------------------------------------------------
export async function startDriveUpload(conn: DriveConnection, u: {
  projectId: string; folderId: string; ext: string; contentType: string; size: number; name: string; versionNo: number; userId: string; origin: string;
}) {
  const path = `${u.projectId}/${randomUUID()}.${u.ext}`;
  const parentId = await ensureFolderDriveId(conn, u.folderId);
  const admin = createAdminClient();
  const { data: row, error } = await admin.from("drive_uploads").insert({
    company_id: conn.company_id, project_id: u.projectId, folder_id: u.folderId, storage_path: path,
    size_bytes: u.size, mime_type: u.contentType, created_by: u.userId,
  }).select("token").single();
  if (error) throw new Error(`drive upload: ${error.message}`);
  const sessionUrl = await startResumableUpload(conn.company_id, {
    name: versionName(u.name, u.versionNo), parentId, mimeType: u.contentType, size: u.size,
    appProperties: { crm_upload: row.token }, origin: u.origin,
  });
  return { sessionUrl, path, token: row.token };
}

/**
 * After the browser's upload: checks the Drive file really came from this session (token on the file,
 * right folder and size), then records it in the ledger and the mapping so the database can register it.
 * Returns an error code for dbError, or null.
 */
export async function confirmDriveUpload(conn: DriveConnection, u: { token: string; driveFileId: string; path: string; folderId: string; userId: string; name: string }) {
  const admin = createAdminClient();
  const { data: up } = await admin.from("drive_uploads").select("*").eq("token", u.token).maybeSingle();
  if (!up || up.storage_path !== u.path || up.folder_id !== u.folderId || up.created_by !== u.userId || up.company_id !== conn.company_id) {
    return "invalid_file" as const;
  }
  const file = await getFile(conn.company_id, u.driveFileId);
  const parentId = await ensureFolderDriveId(conn, u.folderId);
  if (!file || file.trashed || file.appProperties?.crm_upload !== u.token || Number(file.size ?? -1) !== Number(up.size_bytes) || !file.parents?.includes(parentId)) {
    return "file_not_uploaded" as const;
  }
  await recordConfirmed("projects", u.path, Number(up.size_bytes), up.mime_type);
  const { error } = await admin.from("drive_items").insert({
    drive_id: file.id, company_id: conn.company_id, kind: "file", project_id: up.project_id, storage_path: u.path, name: file.name,
  });
  if (error) return "invalid_file" as const;
  await admin.from("drive_uploads").delete().eq("token", u.token);
  return null;
}

/** Undo after a refused registration: the Drive file to the trash, mapping and ledger row gone. */
export async function discardDriveUpload(conn: DriveConnection, driveFileId: string, path: string) {
  await trashFile(conn.company_id, driveFileId).catch(() => undefined);
  await createAdminClient().from("drive_items").delete().eq("drive_id", driveFileId);
  await forgetObjects("projects", [path]).catch(() => undefined);
}

/** Best effort: keep the Drive copy's name and folder in step with a CRM rename or move. */
export async function mirrorFileToDrive(conn: DriveConnection, fileId: string) {
  const admin = createAdminClient();
  const { data: f } = await admin.from("project_files").select("name, folder_id, current_version_id").eq("id", fileId).maybeSingle();
  if (!f?.current_version_id) return;
  const { data: v } = await admin.from("project_file_versions").select("storage_path, version_no").eq("id", f.current_version_id).maybeSingle();
  if (!v) return;
  const item = await driveFileFor(v.storage_path);
  if (!item) return;
  const file = await getFile(conn.company_id, item.drive_id);
  if (!file) return;
  const parent = await ensureFolderDriveId(conn, f.folder_id);
  const name = versionName(f.name, v.version_no);
  const move = !file.parents?.includes(parent);
  if (file.name === name && !move) return;
  await updateFile(conn.company_id, item.drive_id, {
    name, ...(move ? { addParents: parent, removeParents: (file.parents ?? []).join(",") || undefined } : {}),
  });
  await admin.from("drive_items").update({ name }).eq("drive_id", item.drive_id);
}

/** Trash the Drive copies of these paths (deleting a folder for good); returns the paths still on Tigris. */
export async function trashDrivePaths(companyId: string, paths: string[]) {
  const onDrive = await driveIdsFor(paths);
  for (const [, id] of onDrive) {
    try {
      await trashFile(companyId, id);
    } catch (e) {
      // A file someone else added to a shared folder: only its owner can trash it. Forget it here.
      if (!(e instanceof DriveError && (e.status === 403 || e.status === 404))) throw e;
    }
  }
  if (onDrive.size) {
    const ids = [...onDrive.values()];
    for (let i = 0; i < ids.length; i += 200) await createAdminClient().from("drive_items").delete().in("drive_id", ids.slice(i, i + 200));
  }
  return paths.filter((p) => !onDrive.has(p));
}

// ---------------------------------------------------------------------------
// Copying files that are still on Tigris (never deletes them from Tigris)
// ---------------------------------------------------------------------------
type Unmapped = { version_id: string; path: string; name: string; size: number; mime: string; version_no: number; folder_id: string; project_id: string };

export async function copyBatchToDrive(conn: DriveConnection, budgetMs: number, skip: Set<string>) {
  const started = Date.now();
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("drive_unmapped_versions", { p_company_id: conn.company_id, p_limit: 100 });
  if (error) throw new Error(error.message);
  const list = data as unknown as { total: number; items: Unmapped[] };
  let copied = 0;
  const failed: { path: string; name: string; error: string }[] = [];
  for (const v of list.items) {
    if (skip.has(v.path)) continue;
    if (Date.now() - started > budgetMs) break;
    if (!PROJECT_FILE_RE.test(v.path)) { failed.push({ path: v.path, name: v.name, error: "unexpected path" }); continue; }
    try {
      const obj = await getObjectStream("projects", v.path);
      if (!obj) { failed.push({ path: v.path, name: v.name, error: "missing in Tigris" }); continue; }
      const parentId = await ensureFolderDriveId(conn, v.folder_id);
      const session = await startResumableUpload(conn.company_id, {
        name: versionName(v.name, v.version_no), parentId, mimeType: v.mime, size: obj.size,
        appProperties: { crm_copy: v.version_id },
      });
      const file = await uploadStream(session, obj.body, obj.size, v.mime);
      if (Number(file.size ?? -1) !== obj.size) {
        await trashFile(conn.company_id, file.id).catch(() => undefined);
        failed.push({ path: v.path, name: v.name, error: "size mismatch after upload" });
        continue;
      }
      const { error: e } = await admin.from("drive_items").insert({
        drive_id: file.id, company_id: conn.company_id, kind: "file", project_id: v.project_id, storage_path: v.path, name: file.name,
      });
      if (e) {
        // Copied twice at once (two tabs): keep the first copy.
        await trashFile(conn.company_id, file.id).catch(() => undefined);
        if (e.code !== "23505") failed.push({ path: v.path, name: v.name, error: e.message });
        continue;
      }
      copied++;
    } catch (e) {
      failed.push({ path: v.path, name: v.name, error: e instanceof DriveError ? `Drive ${e.status}` : e instanceof Error ? e.message.slice(0, 120) : "failed" });
    }
  }
  return { copied, failed, remaining: Math.max(0, list.total - copied) };
}

// ---------------------------------------------------------------------------
// Signed links to the streaming route, like presigned URLs: authorized when issued, short-lived.
// ---------------------------------------------------------------------------
function linkKey() {
  return createHmac("sha256", serverEnv("SUPABASE_SECRET_KEY")).update("crm:project-file-link:v1").digest();
}

const sign = (versionId: string, exp: number, download: boolean) =>
  createHmac("sha256", linkKey()).update(`${versionId}.${exp}.${download ? 1 : 0}`).digest("base64url");

export function signedFileLink(versionId: string, download: boolean, ttlSeconds = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `/api/project-files/${versionId}?e=${exp}&d=${download ? 1 : 0}&s=${sign(versionId, exp, download)}`;
}

export function verifyFileLink(versionId: string, e: string | null, d: string | null, s: string | null) {
  if (!e || !s || !/^\d{1,12}$/.test(e) || (d !== "0" && d !== "1")) return null;
  const exp = Number(e);
  if (exp < Date.now() / 1000) return null;
  const want = Buffer.from(sign(versionId, exp, d === "1"));
  const got = Buffer.from(s);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return { download: d === "1" };
}
