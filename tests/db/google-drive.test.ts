import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createCompany, createDb, createUser, one, recordObject, rows, type Db } from "./harness";

// 20261008006500_google_drive: connection kept server-side, Drive → CRM imports, renames, trash.

let db: Db;
let gardens: string;
let admin: string, designer: string, sales: string;
let project: string, boq: string, proofs: string;

const svc = <T>(sql: string, params: unknown[] = []) => asService(db, async (tx) => (await one<{ r: T }>(tx, sql, params)).r);

beforeAll(async () => {
  db = await createDb();
  gardens = await createCompany(db, "Star Gardens");
  await db.query("update public.companies set features = array['projects'] where id = $1", [gardens]);
  admin = await createUser(db, "gd_admin", "admin", "Admin", gardens);
  designer = await createUser(db, "gd_ld", "landscape_designer" as never, "Diny", gardens);
  sales = await createUser(db, "gd_sales", "sales", "Bala", gardens);
  project = await asUser(db, admin, async (tx) => (await one<{ id: string }>(tx,
    `select public.create_project(p_name => 'Hari', p_client_name => 'Hari', p_start => '2026-10-01', p_end => '2026-11-01', p_members => $1::jsonb) as id`,
    [JSON.stringify([{ user_id: designer, role: "landscape_designer" }])])).id);
  boq = (await one<{ id: string }>(db, "select id from public.project_folders where project_id = $1 and system_key = 'boq'", [project])).id;
  proofs = (await one<{ id: string }>(db, "select id from public.project_folders where project_id = $1 and system_key = 'payment_proofs'", [project])).id;
});

describe("google drive connection", () => {
  it("keeps the token in Vault and out of reach of signed-in users", async () => {
    await svc("select public.drive_save_connection($1, 'Owner@Example.com ', 'refresh-1', 'root-1', 'tok-1', $2) as r", [gardens, admin]);
    expect(await svc<string>("select public.drive_refresh_token($1) as r", [gardens])).toBe("refresh-1");
    await expect(asUser(db, admin, (tx) => tx.query("select * from public.drive_connections"))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, admin, (tx) => tx.query("select public.drive_refresh_token($1)", [gardens]))).rejects.toThrow(/permission denied/);
    const status = await asUser(db, admin, async (tx) => (await one<{ r: Record<string, unknown> }>(tx, "select public.drive_status() as r")).r);
    expect(status).toMatchObject({ connected: true, google_email: "owner@example.com", status: "active", root_folder_id: "root-1" });
    expect(JSON.stringify(status)).not.toContain("refresh-1");
    await expect(asUser(db, designer, (tx) => tx.query("select public.drive_status()"))).rejects.toThrow(/forbidden/);
    await expect(asUser(db, sales, (tx) => tx.query("select public.drive_status()"))).rejects.toThrow(/forbidden/);
  });

  it("replaces the token on reconnect without a second Vault secret", async () => {
    const before = (await one<{ n: number }>(db, "select count(*)::int as n from vault.secrets")).n;
    await svc("select public.drive_save_connection($1, 'owner@example.com', 'refresh-2', 'root-1', null, $2) as r", [gardens, admin]);
    expect(await svc<string>("select public.drive_refresh_token($1) as r", [gardens])).toBe("refresh-2");
    expect((await one<{ n: number }>(db, "select count(*)::int as n from vault.secrets")).n).toBe(before);
    expect((await one<{ changes_token: string }>(db, "select changes_token from public.drive_connections where company_id = $1", [gardens])).changes_token).toBe("tok-1");
  });

  it("lets only one sync run hold the lease", async () => {
    expect(await svc<boolean>("select public.drive_claim_sync($1, 60) as r", [gardens])).toBe(true);
    expect(await svc<boolean>("select public.drive_claim_sync($1, 60) as r", [gardens])).toBe(false);
    await db.query("update public.drive_connections set sync_lease_until = now() - interval '1 second' where company_id = $1", [gardens]);
    expect(await svc<boolean>("select public.drive_claim_sync($1, 60) as r", [gardens])).toBe(true);
  });
});

describe("drive → CRM", () => {
  let path: string;

  it("imports a file added in Drive into the matching folder, within the quota", async () => {
    path = await recordObject(db, `${project}/${randomUUID()}.pdf`, 1200, "application/pdf", { bucket: "projects" as never });
    const r = await svc<{ file_id: string; version_id: string }>("select public.drive_import_file($1, $2, 'BOQ R2.pdf', $3) as r", [boq, path, admin]);
    const f = await one<{ name: string; folder_id: string; created_by: string }>(db, "select name, folder_id, created_by from public.project_files where id = $1", [r.file_id]);
    expect(f).toEqual({ name: "BOQ R2.pdf", folder_id: boq, created_by: admin });
    // The design team sees it like any upload.
    const seen = await asUser(db, designer, (tx) => rows<{ id: string }>(tx, "select id from public.project_files where id = $1", [r.file_id]));
    expect(seen).toHaveLength(1);
    await expect(svc("select public.drive_import_file($1, $2, 'again.pdf', $3) as r", [boq, path, admin])).rejects.toThrow(/invalid_file/);
    const unconfirmed = `${project}/${randomUUID()}.pdf`;
    await expect(svc("select public.drive_import_file($1, $2, 'x.pdf', $3) as r", [boq, unconfirmed, admin])).rejects.toThrow(/file_not_uploaded/);
    await db.query("update public.projects set storage_quota_bytes = 1500 where id = $1", [project]);
    const big = await recordObject(db, `${project}/${randomUUID()}.pdf`, 1000, "application/pdf", { bucket: "projects" as never });
    await expect(svc("select public.drive_import_file($1, $2, 'big.pdf', $3) as r", [boq, big, admin])).rejects.toThrow(/storage_full/);
    await db.query("update public.projects set storage_quota_bytes = 107374182400 where id = $1", [project]);
  });

  it("applies renames, moves, trash and restore to the current version only", async () => {
    const id = (await one<{ id: string }>(db, "select f.id from public.project_files f join public.project_file_versions v on v.id = f.current_version_id where v.storage_path = $1", [path])).id;
    const site = (await one<{ id: string }>(db, "select id from public.project_folders where project_id = $1 and system_key = 'site_images'", [project])).id;
    await svc("select public.drive_apply_file_change($1, 'BOQ final.pdf', $2, false) as r", [path, site]);
    expect(await one(db, "select name, folder_id, archived_at from public.project_files where id = $1", [id])).toEqual({ name: "BOQ final.pdf", folder_id: site, archived_at: null });
    // Never into or out of the private Payment proofs folder.
    await svc("select public.drive_apply_file_change($1, 'BOQ final.pdf', $2, false) as r", [path, proofs]);
    expect((await one<{ folder_id: string }>(db, "select folder_id from public.project_files where id = $1", [id])).folder_id).toBe(site);
    await svc("select public.drive_apply_file_change($1, null, null, true) as r", [path]);
    expect((await one<{ archived_at: string | null }>(db, "select archived_at from public.project_files where id = $1", [id])).archived_at).not.toBeNull();
    await svc("select public.drive_apply_file_change($1, null, null, false) as r", [path]);
    expect((await one<{ archived_at: string | null }>(db, "select archived_at from public.project_files where id = $1", [id])).archived_at).toBeNull();
    // An unknown path does nothing.
    await svc("select public.drive_apply_file_change($1, 'x', null, true) as r", [`${project}/${randomUUID()}.pdf`]);
  });

  it("creates sub-folders from Drive, as private as their parent, with unique names", async () => {
    const a = await svc<string>("select public.drive_create_folder($1, $2, 'Receipts', $3) as r", [project, proofs, admin]);
    const b = await svc<string>("select public.drive_create_folder($1, $2, 'receipts', $3) as r", [project, proofs, admin]);
    const fs = await rows<{ name: string; restricted: boolean }>(db, "select name, restricted from public.project_folders where id = any($1) order by name", [[a, b]]);
    expect(fs).toEqual([{ name: "Receipts", restricted: true }, { name: "receipts (2)", restricted: true }]);
    const designerSees = await asUser(db, designer, (tx) => rows(tx, "select id from public.project_folders where id = any($1)", [[a, b]]));
    expect(designerSees).toEqual([]);
    const top = await svc<string>("select public.drive_create_folder($1, null, 'BOQ', $2) as r", [project, admin]);
    expect(await one(db, "select name, parent_id, restricted from public.project_folders where id = $1", [top])).toEqual({ name: "BOQ (2)", parent_id: null, restricted: false });
    await expect(svc("select public.drive_create_folder($1, $2, 'x', $3) as r", [randomUUID(), proofs, admin])).rejects.toThrow(/not_found/);
  });

  it("lists the versions still on Tigris", async () => {
    const r = await svc<{ total: number; items: { path: string }[] }>("select public.drive_unmapped_versions($1, 10) as r", [gardens]);
    expect(r.total).toBeGreaterThan(0);
    expect(r.items.map((i) => i.path)).toContain(path);
    await db.query("insert into public.drive_items (drive_id, company_id, kind, project_id, storage_path) values ('d-1', $1, 'file', $2, $3)", [gardens, project, path]);
    const after = await svc<{ total: number; items: { path: string }[] }>("select public.drive_unmapped_versions($1, 10) as r", [gardens]);
    expect(after.items.map((i) => i.path)).not.toContain(path);
    expect(after.total).toBe(r.total - 1);
  });

  it("forgets the token on disconnect but remembers the account and keeps the file mappings", async () => {
    const secrets = (await one<{ n: number }>(db, "select count(*)::int as n from vault.secrets")).n;
    await svc("select public.drive_forget_connection($1) as r", [gardens]);
    expect(await svc<string | null>("select public.drive_refresh_token($1) as r", [gardens])).toBeNull();
    expect((await one<{ n: number }>(db, "select count(*)::int as n from vault.secrets")).n).toBe(secrets - 1);
    expect(await one(db, "select google_email, status from public.drive_connections where company_id = $1", [gardens]))
      .toEqual({ google_email: "owner@example.com", status: "disconnected" });
    const status = await asUser(db, admin, async (tx) => (await one<{ r: { connected: boolean } }>(tx, "select public.drive_status() as r")).r);
    expect(status.connected).toBe(false);
    expect((await one<{ n: number }>(db, "select count(*)::int as n from public.drive_items where company_id = $1", [gardens])).n).toBe(1);
    // Reconnecting stores a new secret.
    await svc("select public.drive_save_connection($1, 'owner@example.com', 'refresh-3', 'root-1', 'tok-2', $2) as r", [gardens, admin]);
    expect(await svc<string>("select public.drive_refresh_token($1) as r", [gardens])).toBe("refresh-3");
  });
});

describe("drive sharing and the private root", () => {
  it("keeps one share per person and folder, out of reach of signed-in users", async () => {
    const insert = (email: string, projectId: string | null, perm: string) => db.query(
      `insert into public.drive_shares (company_id, email, project_id, role, drive_id, permission_id, created_by)
       values ($1, $2, $3, 'writer', 'root-1', $4, $5)`, [gardens, email, projectId, perm, admin]);
    await insert("d@example.com", null, "p1");
    await expect(insert("D@Example.com", null, "p2")).rejects.toThrow(/duplicate key/);
    await insert("d@example.com", project, "p3");
    await expect(insert("d@example.com", project, "p4")).rejects.toThrow(/duplicate key/);
    await expect(db.query(
      `insert into public.drive_shares (company_id, email, role, drive_id, permission_id) values ($1, 'x@example.com', 'owner', 'r', 'p')`, [gardens],
    )).rejects.toThrow(/check constraint/);
    await expect(asUser(db, admin, (tx) => tx.query("select * from public.drive_shares"))).rejects.toThrow(/permission denied/);
  });

  it("maps one private folder per project, apart from the shared one", async () => {
    await db.query(`insert into public.drive_items (drive_id, company_id, kind, project_id, name) values ('shared-p', $1, 'project', $2, 'P')`, [gardens, project])
      .catch(() => undefined); // may exist from the import tests
    await db.query(`insert into public.drive_items (drive_id, company_id, kind, project_id, name) values ('private-p', $1, 'private_project', $2, 'P')`, [gardens, project]);
    await expect(db.query(
      `insert into public.drive_items (drive_id, company_id, kind, project_id, name) values ('private-p2', $1, 'private_project', $2, 'P')`, [gardens, project],
    )).rejects.toThrow(/duplicate key/);
    await expect(db.query(
      `insert into public.drive_items (drive_id, company_id, kind, project_id, folder_id) values ('bad', $1, 'private_project', $2, $3)`, [gardens, project, proofs],
    )).rejects.toThrow(/check constraint/);
  });

  it("looks the private root up again when the shared root changes", async () => {
    await db.query("update public.drive_connections set private_folder_id = 'priv-root' where company_id = $1", [gardens]);
    const root = (await one<{ root_folder_id: string }>(db, "select root_folder_id from public.drive_connections where company_id = $1", [gardens])).root_folder_id;
    await svc("select public.drive_save_connection($1, (select google_email from public.drive_connections where company_id = $1), 'refresh-x', $2, null, $3) as r", [gardens, root, admin]);
    expect((await one<{ p: string | null }>(db, "select private_folder_id as p from public.drive_connections where company_id = $1", [gardens])).p).toBe("priv-root");
    await svc("select public.drive_save_connection($1, (select google_email from public.drive_connections where company_id = $1), 'refresh-y', 'root-new', null, $2) as r", [gardens, admin]);
    expect((await one<{ p: string | null }>(db, "select private_folder_id as p from public.drive_connections where company_id = $1", [gardens])).p).toBeNull();
  });
});

describe("year/month folders", () => {
  it("keeps one year and one month folder per root, out of reach of users", async () => {
    const add = (id: string, priv: boolean, year: number, month: number | null) => db.query(
      "insert into public.drive_period_folders (drive_id, company_id, private, year, month) values ($1, $2, $3, $4, $5)", [id, gardens, priv, year, month]);
    await add("y-2026", false, 2026, null);
    await add("m-2026-12", false, 2026, 12);
    await add("py-2026", true, 2026, null);
    await expect(add("y-2026-b", false, 2026, null)).rejects.toThrow(/duplicate key/);
    await expect(add("m-2026-12-b", false, 2026, 12)).rejects.toThrow(/duplicate key/);
    await expect(add("bad", false, 2026, 13)).rejects.toThrow(/check constraint/);
    await expect(asUser(db, admin, (tx) => tx.query("select * from public.drive_period_folders"))).rejects.toThrow(/permission denied/);
  });

  it("forgets them when the root folder changes", async () => {
    const email = (await one<{ e: string }>(db, "select google_email as e from public.drive_connections where company_id = $1", [gardens])).e;
    const root = (await one<{ r: string }>(db, "select root_folder_id as r from public.drive_connections where company_id = $1", [gardens])).r;
    await svc("select public.drive_save_connection($1, $2, 'refresh-z', $3, null, $4) as r", [gardens, email, root, admin]);
    expect((await one<{ n: number }>(db, "select count(*)::int as n from public.drive_period_folders where company_id = $1", [gardens])).n).toBe(3);
    await svc("select public.drive_save_connection($1, $2, 'refresh-z2', 'root-other', null, $3) as r", [gardens, email, admin]);
    expect((await one<{ n: number }>(db, "select count(*)::int as n from public.drive_period_folders where company_id = $1", [gardens])).n).toBe(0);
  });
});
