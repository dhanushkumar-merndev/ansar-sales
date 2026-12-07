import "server-only";
import { randomUUID } from "node:crypto";
import { baseName, DriveAuthError, FOLDER_MIME, getFile, listChanges, startPageToken, updateFile, type DriveChange, type DriveFile } from "@/lib/google-drive";
import { forgetObjects, recordConfirmed } from "@/lib/storage";
import { PROJECT_FILE_MAX_BYTES, PROJECT_FILE_TYPES, projectFileExt } from "@/lib/storage-paths";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  type DriveConnection, ensureFolderDriveId, ensurePeriodFolder, ensureProjectDriveId, projectFolderName, projectPeriod,
} from "@/server/drive";

// Two-way sync for one company, run by the cron route every 5 minutes and by "Sync now":
//  1. CRM → Drive: every active project and folder has its Drive folder, with the CRM's name.
//  2. Drive → CRM: the Drive change feed. New files/folders inside the project folders are added,
//     renames, moves and trash/restore are applied. Files the CRM uploaded itself are skipped.
// Changes outside the CRM's folders (the rest of the account's Drive) are ignored.

export type SyncResult = { folders: number; imported: number; updated: number; skipped: number; error?: string };

const TREE_CALL_BUDGET = 150;
const MAX_CHANGE_PAGES = 10;

export async function syncCompany(conn: DriveConnection, budgetMs: number): Promise<SyncResult> {
  const admin = createAdminClient();
  const started = Date.now();
  const result: SyncResult = { folders: 0, imported: 0, updated: 0, skipped: 0 };
  const { data: claimed } = await admin.rpc("drive_claim_sync", { p_company_id: conn.company_id, p_seconds: Math.ceil(budgetMs / 1000) + 60 });
  if (!claimed) return { ...result, error: "busy" };
  try {
    result.folders = await mirrorTree(conn, () => Date.now() - started < budgetMs / 2);
    await pullChanges(conn, result, () => Date.now() - started < budgetMs);
    await admin.from("drive_uploads").delete().lt("created_at", new Date(Date.now() - 2 * 86_400_000).toISOString());
    await admin.from("drive_connections").update({ last_sync_at: new Date().toISOString(), last_error: null, sync_lease_until: null }).eq("company_id", conn.company_id);
    return result;
  } catch (e) {
    const message = e instanceof DriveAuthError ? e.message : `Sync failed: ${e instanceof Error ? e.message.slice(0, 300) : "unknown error"}`;
    await admin.from("drive_connections").update({ last_error: message, sync_lease_until: null }).eq("company_id", conn.company_id);
    return { ...result, error: message };
  }
}

/** Creates missing Drive folders and renames Drive folders whose CRM name changed. Returns Drive calls made. */
async function mirrorTree(conn: DriveConnection, more: () => boolean) {
  const admin = createAdminClient();
  let calls = 0;
  const { data: projects } = await admin.from("projects").select("id, code, name, start_date, created_at")
    .eq("company_id", conn.company_id).is("archived_at", null).order("created_at").limit(500);
  if (!projects?.length) return 0;
  const { data: items } = await admin.from("drive_items").select("drive_id, kind, project_id, folder_id, name, parent_id")
    .eq("company_id", conn.company_id).in("kind", ["project", "private_project", "folder"]);
  const byProject = new Map((items ?? []).filter((i) => i.kind === "project").map((i) => [i.project_id, i]));
  const byPrivate = new Map((items ?? []).filter((i) => i.kind === "private_project").map((i) => [i.project_id, i]));
  const byFolder = new Map((items ?? []).filter((i) => i.kind === "folder").map((i) => [i.folder_id!, i]));

  // Keeps a project folder's name and its year/month folder in step with the CRM (the start date can change).
  const align = async (m: { drive_id: string; name: string | null; parent_id: string | null }, want: string, parent: string) => {
    if (m.name === want && m.parent_id === parent) return;
    let move: { addParents: string; removeParents?: string } | null = null;
    if (m.parent_id !== parent) {
      const file = await getFile(conn.company_id, m.drive_id);
      if (!file) return;
      const old = (file.parents ?? []).filter((x) => x !== parent);
      move = { addParents: parent, removeParents: old.join(",") || undefined };
    }
    await updateFile(conn.company_id, m.drive_id, { ...(m.name !== want ? { name: want } : {}), ...(move ?? {}) });
    await admin.from("drive_items").update({ name: want, parent_id: parent }).eq("drive_id", m.drive_id);
    calls++;
  };
  for (const p of projects) {
    if (calls >= TREE_CALL_BUDGET || !more()) return calls;
    const want = projectFolderName(p.code, p.name);
    const { year, month } = projectPeriod(p.start_date, p.created_at);
    const m = byProject.get(p.id);
    if (!m) {
      await ensureProjectDriveId(conn, p.id);
      calls++;
    } else await align(m, want, await ensurePeriodFolder(conn, false, year, month));
    const priv = byPrivate.get(p.id);
    if (priv) await align(priv, want, await ensurePeriodFolder(conn, true, year, month));
  }
  const ids = projects.map((p) => p.id);
  for (let i = 0; i < ids.length; i += 100) {
    const { data: folders } = await admin.from("project_folders").select("id, name, parent_id")
      .in("project_id", ids.slice(i, i + 100)).is("archived_at", null).order("parent_id", { nullsFirst: true }).limit(5000);
    for (const f of folders ?? []) {
      if (calls >= TREE_CALL_BUDGET || !more()) return calls;
      const m = byFolder.get(f.id);
      if (!m) {
        await ensureFolderDriveId(conn, f.id);
        calls++;
      } else if (m.name !== f.name) {
        await updateFile(conn.company_id, m.drive_id, { name: f.name });
        await admin.from("drive_items").update({ name: f.name }).eq("drive_id", m.drive_id);
        calls++;
      }
    }
  }
  return calls;
}

type Item = { drive_id: string; kind: string; project_id: string; folder_id: string | null; storage_path: string | null; name: string | null };

async function itemsFor(companyId: string, ids: string[]) {
  const out = new Map<string, Item>();
  const admin = createAdminClient();
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await admin.from("drive_items").select("drive_id, kind, project_id, folder_id, storage_path, name")
      .eq("company_id", companyId).in("drive_id", ids.slice(i, i + 200));
    for (const r of data ?? []) out.set(r.drive_id, r);
  }
  return out;
}

async function pullChanges(conn: DriveConnection, result: SyncResult, more: () => boolean) {
  const admin = createAdminClient();
  let token = conn.changes_token;
  if (!token) {
    // First run after connecting without a token: start from now.
    token = await startPageToken(conn.company_id);
    await admin.from("drive_connections").update({ changes_token: token }).eq("company_id", conn.company_id);
    return;
  }
  for (let page = 0; page < MAX_CHANGE_PAGES && more(); page++) {
    const r = await listChanges(conn.company_id, token);
    await applyChanges(conn, r.changes, result);
    const next = r.nextPageToken ?? r.newStartPageToken;
    if (!next) break;
    token = next;
    // Saved after each page, so a crash only repeats one page (applying a change twice is harmless).
    await admin.from("drive_connections").update({ changes_token: token }).eq("company_id", conn.company_id);
    if (!r.nextPageToken) break;
  }
}

async function applyChanges(conn: DriveConnection, changes: DriveChange[], result: SyncResult) {
  if (!changes.length) return;
  const admin = createAdminClient();
  const ids = new Set<string>();
  for (const c of changes) {
    ids.add(c.fileId);
    for (const p of c.file?.parents ?? []) ids.add(p);
  }
  const known = await itemsFor(conn.company_id, [...ids]);
  // Folders first (new folders may hold new files of the same batch), repeated while new ones appear.
  const folders = changes.filter((c) => c.file?.mimeType === FOLDER_MIME);
  const files = changes.filter((c) => c.file?.mimeType !== FOLDER_MIME);

  let progress = true;
  const pending = new Set(folders);
  while (progress && pending.size) {
    progress = false;
    for (const c of [...pending]) {
      const done = await applyFolder(conn, c, known);
      if (done !== "wait") {
        pending.delete(c);
        if (done === "created") { progress = true; result.updated++; }
      }
    }
  }

  for (const c of files) {
    const own = known.get(c.fileId);
    if (own?.kind === "file") {
      const parentFolder = c.file?.parents?.map((p) => known.get(p)).find((i) => i?.kind === "folder")?.folder_id ?? null;
      const trashed = !!c.removed || !!c.file?.trashed;
      const name = c.file ? baseName(c.file.name) : null;
      const { error } = await admin.rpc("drive_apply_file_change", { p_path: own.storage_path!, p_name: name, p_folder_id: parentFolder, p_trashed: trashed });
      if (!error) {
        result.updated++;
        if (c.file && c.file.name !== own.name) await admin.from("drive_items").update({ name: c.file.name }).eq("drive_id", own.drive_id);
      }
      continue;
    }
    if (own || c.removed || !c.file || c.file.trashed) continue;
    const imported = await importFile(conn, c.file, known);
    if (imported === "imported") result.imported++;
    else if (imported === "skipped") result.skipped++;
  }
}

/** A Drive folder change: rename a known CRM folder, or add a new one made inside a project folder. */
async function applyFolder(conn: DriveConnection, c: DriveChange, known: Map<string, Item>): Promise<"created" | "done" | "wait"> {
  const admin = createAdminClient();
  const f = c.file;
  const own = known.get(c.fileId);
  if (own) {
    if (own.kind === "folder" && f && !f.trashed && !c.removed && f.name !== own.name) {
      // Standard folders keep their names; the tree mirror renames them back in Drive.
      const { data: folder } = await admin.from("project_folders").select("system_key").eq("id", own.folder_id!).maybeSingle();
      if (folder && !folder.system_key) {
        const { error } = await admin.from("project_folders").update({ name: f.name.slice(0, 80) }).eq("id", own.folder_id!).is("archived_at", null);
        if (!error) await admin.from("drive_items").update({ name: f.name }).eq("drive_id", own.drive_id);
      }
    }
    return "done";
  }
  if (!f || f.trashed || c.removed) return "done";
  const parent = f.parents?.map((p) => known.get(p)).find((i) => i && (i.kind === "folder" || i.kind === "project"));
  if (!parent) return f.parents?.length ? "wait" : "done";
  const { data: id, error } = await admin.rpc("drive_create_folder", {
    p_project_id: parent.project_id, p_parent_id: parent.kind === "folder" ? parent.folder_id : null, p_name: f.name, p_actor: conn.connected_by,
  });
  if (error || !id) return "done";
  const { data: made } = await admin.from("project_folders").select("name").eq("id", id).single();
  const { error: mapError } = await admin.from("drive_items").insert({
    drive_id: f.id, company_id: conn.company_id, kind: "folder", project_id: parent.project_id, folder_id: id, name: made?.name ?? f.name,
  });
  if (mapError) return "done";
  known.set(f.id, { drive_id: f.id, kind: "folder", project_id: parent.project_id, folder_id: id, storage_path: null, name: f.name });
  return "created";
}

/** A file added straight in Drive inside a CRM folder becomes a CRM file. */
async function importFile(conn: DriveConnection, f: DriveFile, known: Map<string, Item>): Promise<"imported" | "skipped" | "ignored"> {
  // Uploaded or copied by the CRM: registered by that flow, never imported twice.
  if (f.appProperties?.crm_upload || f.appProperties?.crm_copy) return "ignored";
  const folder = f.parents?.map((p) => known.get(p)).find((i) => i?.kind === "folder");
  if (!folder?.folder_id) return "ignored";
  if (f.mimeType.startsWith("application/vnd.google-apps.")) return "skipped"; // Google Docs/Sheets have no file to keep
  const ext = projectFileExt(f.name);
  const contentType = PROJECT_FILE_TYPES[ext];
  const size = Number(f.size ?? 0);
  if (!contentType || size <= 0 || size > PROJECT_FILE_MAX_BYTES) return "skipped";

  const admin = createAdminClient();
  const path = `${folder.project_id}/${randomUUID()}.${ext}`;
  await recordConfirmed("projects", path, size, contentType);
  const { error: mapError } = await admin.from("drive_items").insert({
    drive_id: f.id, company_id: conn.company_id, kind: "file", project_id: folder.project_id, storage_path: path, name: f.name,
  });
  if (mapError) {
    await forgetObjects("projects", [path]).catch(() => undefined);
    return "ignored";
  }
  const { error } = await admin.rpc("drive_import_file", { p_folder_id: folder.folder_id, p_path: path, p_name: baseName(f.name).slice(0, 200), p_actor: conn.connected_by });
  if (error) {
    // Archived folder, over quota, …: leave the file in Drive, untouched; try again only if it changes.
    await admin.from("drive_items").delete().eq("drive_id", f.id);
    await forgetObjects("projects", [path]).catch(() => undefined);
    return "skipped";
  }
  known.set(f.id, { drive_id: f.id, kind: "file", project_id: folder.project_id, folder_id: null, storage_path: path, name: f.name });
  return "imported";
}
