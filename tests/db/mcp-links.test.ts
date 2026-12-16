import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createCompany, createDb, createLead, createUser, one, recordObject, rows, type Db } from "./harness";

// 20261008007100_mcp_links: the "Connect ChatGPT" secret link per company.

let db: Db;
let gardens: string, other: string;
let admin: string, admin2: string, sales: string, account: string, otherAdmin: string;
let leadA: string, leadB: string, project: string, boq: string, proofs: string;

type Json = Record<string, unknown>;
const svc = <T = Json>(sql: string, params: unknown[] = []) => asService(db, async (tx) => (await one<{ r: T }>(tx, sql, params)).r);
const as = <T = Json>(user: string, sql: string, params: unknown[] = []) => asUser(db, user, async (tx) => (await one<{ r: T }>(tx, sql, params)).r);

async function newLink(user: string, sections = ["leads", "projects", "finance"], extra: { rate?: number; expires?: number | null; alert?: boolean } = {}) {
  return as<Json & { token: string; id: string }>(user,
    "select public.create_mcp_link($1, $2::text[], $3, $4, 15, $5) as r",
    ["ChatGPT", sections, extra.expires === undefined ? 90 : extra.expires, extra.rate ?? 60, extra.alert ?? true]);
}

beforeAll(async () => {
  db = await createDb();
  gardens = await createCompany(db, "Star Gardens");
  other = await createCompany(db, "Other Co");
  await db.query("update public.companies set features = array['projects'] where id = $1", [gardens]);
  admin = await createUser(db, "mcp_admin", "admin", "Asha", gardens);
  admin2 = await createUser(db, "mcp_admin2", "admin", "Bala", gardens);
  sales = await createUser(db, "mcp_sales", "sales", "Chitra", gardens);
  account = await createUser(db, "mcp_acc", "account", "Deepa", gardens);
  otherAdmin = await createUser(db, "mcp_other", "admin", "Other", other);
  leadA = await createLead(db, sales, { name: "Hari 100%_off", phone: "+919876543210", note: "Wants a garden" });
  leadB = await createLead(db, otherAdmin, { name: "Hari elsewhere" });
  project = await asUser(db, admin, async (tx) => (await one<{ id: string }>(tx,
    `select public.create_project(p_name => 'Hari Residence', p_client_name => 'Hari', p_start => '2026-10-01', p_end => '2026-12-01') as id`)).id);
  boq = (await one<{ id: string }>(db, "select id from public.project_folders where project_id = $1 and system_key = 'boq'", [project])).id;
  proofs = (await one<{ id: string }>(db, "select id from public.project_folders where project_id = $1 and system_key = 'payment_proofs'", [project])).id;
});

describe("admin: links", () => {
  it("lets an admin create a link, shows the token once and stores only its hash", async () => {
    const link = await newLink(admin);
    expect(link.token).toMatch(/^[a-f0-9]{64}$/);
    expect(link).toMatchObject({ label: "ChatGPT", status: "active", rate_per_minute: 60, file_link_minutes: 15, alert_new_place: true });
    const stored = await one<{ token_hash: string }>(db, "select token_hash from public.mcp_links where id = $1", [link.id]);
    expect(stored.token_hash).not.toBe(link.token);
    const list = await as<Json[]>(admin, "select public.list_mcp_links() as r");
    expect(JSON.stringify(list)).not.toContain(link.token);
    expect(JSON.stringify(list)).not.toContain(stored.token_hash);
    // Another admin of the company is alerted (the creator isn't).
    const alerts = await rows(db, "select recipient_id from public.app_notifications where kind = 'mcp_link' and payload ->> 'event' = 'created'");
    expect(alerts.map((a) => a.recipient_id)).toContain(admin2);
    expect(alerts.map((a) => a.recipient_id)).not.toContain(admin);
  });

  it("refuses non-admins and settings outside the dropdowns", async () => {
    await expect(newLink(sales)).rejects.toThrow(/forbidden/);
    await expect(newLink(account)).rejects.toThrow(/forbidden/);
    await expect(asUser(db, sales, (tx) => tx.query("select public.list_mcp_links()"))).rejects.toThrow(/forbidden/);
    await expect(newLink(admin, ["leads"], { rate: 1000 })).rejects.toThrow(/invalid_rate/);
    await expect(newLink(admin, ["leads"], { expires: 5 })).rejects.toThrow(/invalid_expiry/);
    await expect(newLink(admin, ["everything"])).rejects.toThrow(/invalid_sections/);
    await expect(newLink(otherAdmin, ["projects"])).rejects.toThrow(/invalid_sections/); // no projects module there
    await expect(asUser(db, null as never, (tx) => tx.query("select public.mcp_overview('x')"))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, admin, (tx) => tx.query("select public.mcp_overview('x')"))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, admin, (tx) => tx.query("select * from public.mcp_links"))).rejects.toThrow(/permission denied/);
  });

  it("changes settings keeping the same token, and revoking stops the link", async () => {
    const link = await newLink(admin);
    const changed = await as(admin, "select public.update_mcp_link($1, 'Renamed', array['leads'], null, 30, 5, false, false) as r", [link.id]);
    expect(changed).toMatchObject({ label: "Renamed", sections: ["leads"], rate_per_minute: 30, file_link_minutes: 5, alert_new_place: false, expires_at: null });
    expect(await svc("select public.mcp_check($1) as r", [link.token])).toMatchObject({ ok: true, sections: ["leads"] });
    await expect(svc("select public.mcp_list_projects($1) as r", [link.token])).rejects.toThrow(/section_not_allowed/);
    await expect(asUser(db, otherAdmin, (tx) => tx.query("select public.revoke_mcp_link($1)", [link.id]))).rejects.toThrow(/not_found/);
    await as(admin, "select public.revoke_mcp_link($1) as r", [link.id]);
    expect(await svc("select public.mcp_check($1) as r", [link.token])).toMatchObject({ ok: false, error: "invalid_link" });
    await expect(svc("select public.mcp_overview($1) as r", [link.token])).rejects.toThrow(/invalid_link/);
  });

  it("stops working when expired or when its creator is no longer an active admin", async () => {
    const expired = await newLink(admin);
    await db.query("update public.mcp_links set expires_at = now() - interval '1 minute' where id = $1", [expired.id]);
    expect(await svc("select public.mcp_check($1) as r", [expired.token])).toMatchObject({ ok: false });

    const byAdmin2 = await newLink(admin2);
    expect(await svc("select public.mcp_check($1) as r", [byAdmin2.token])).toMatchObject({ ok: true });
    await db.query("update public.profiles set is_active = false where id = $1", [admin2]);
    expect(await svc("select public.mcp_check($1) as r", [byAdmin2.token])).toMatchObject({ ok: false });
    await db.query("update public.profiles set is_active = true where id = $1", [admin2]);
    await db.query("update public.profiles set role = 'sales' where id = $1", [admin2]);
    expect(await svc("select public.mcp_check($1) as r", [byAdmin2.token])).toMatchObject({ ok: false });
    await db.query("update public.profiles set role = 'admin' where id = $1", [admin2]);

    expect(await svc("select public.mcp_check($1) as r", ["0".repeat(64)])).toMatchObject({ ok: false, error: "invalid_link" });
    expect(await svc("select public.mcp_check($1) as r", ["not a token"])).toMatchObject({ ok: false, error: "invalid_link" });
  });
});

describe("the gate", () => {
  it("logs tool calls, rate limits per minute and logs one blocked call", async () => {
    const link = await newLink(admin, ["leads"], { rate: 30, alert: false });
    for (let i = 0; i < 30; i++) {
      expect(await svc("select public.mcp_check($1, 'search_leads', '1.2.3.4', 'ChatGPT') as r", [link.token])).toMatchObject({ ok: true });
    }
    expect(await svc("select public.mcp_check($1, 'search_leads', '1.2.3.4', 'ChatGPT') as r", [link.token]))
      .toMatchObject({ ok: false, error: "rate_limited" });
    await svc("select public.mcp_check($1, 'search_leads', '1.2.3.4', 'ChatGPT') as r", [link.token]);
    // Listing tools isn't a call.
    expect(await svc("select public.mcp_check($1) as r", [link.token])).toMatchObject({ ok: true });
    const counts = await one<{ ok: number; blocked: number }>(db,
      "select count(*) filter (where ok)::int as ok, count(*) filter (where not ok)::int as blocked from public.mcp_link_uses where link_id = $1", [link.id]);
    expect(counts).toEqual({ ok: 30, blocked: 1 });
    expect((await one<{ use_count: number }>(db, "select use_count::int from public.mcp_links where id = $1", [link.id])).use_count).toBe(30);
    const log = await as<{ total: number; items: Json[] }>(admin, "select public.mcp_link_uses($1) as r", [link.id]);
    expect(log.total).toBe(31);
    expect(log.items[0]).toMatchObject({ tool: "search_leads", ip: "1.2.3.4", user_agent: "ChatGPT" });
    await expect(asUser(db, otherAdmin, (tx) => tx.query("select public.mcp_link_uses($1)", [link.id]))).rejects.toThrow(/not_found/);
  });

  it("alerts admins once per new network a day", async () => {
    const link = await newLink(admin, ["leads"]);
    const count = async () => (await one<{ n: number }>(db,
      "select count(*)::int as n from public.app_notifications where kind = 'mcp_link' and payload ->> 'event' = 'new_place' and recipient_id = $1", [admin])).n;
    const before = await count();
    await svc("select public.mcp_check($1, 'overview', '10.0.0.5', 'ua') as r", [link.token]);
    expect(await count()).toBe(before + 1);
    await svc("select public.mcp_check($1, 'overview', '10.0.0.9', 'ua') as r", [link.token]); // same /24
    expect(await count()).toBe(before + 1);
    await svc("select public.mcp_check($1, 'overview', '172.16.4.1', 'ua') as r", [link.token]);
    expect(await count()).toBe(before + 2);
  });
});

describe("data", () => {
  let token: string, leadsOnly: string, noFinance: string;

  beforeAll(async () => {
    token = (await newLink(admin)).token;
    leadsOnly = (await newLink(admin, ["leads"])).token;
    noFinance = (await newLink(admin, ["leads", "projects"])).token;
  });

  it("answers about its own company only", async () => {
    const ov = await svc<Json & { leads: Json }>("select public.mcp_overview($1) as r", [token]);
    expect(ov.company).toBe("Star Gardens");
    expect(ov.leads).toMatchObject({ open: 1 });
    const found = await svc<{ items: Json[]; total: number }>("select public.mcp_search_leads($1, 'Hari') as r", [token]);
    expect(found.total).toBe(1);
    expect(found.items[0]).toMatchObject({ id: leadA, phone: "+919876543210", owner: "Chitra" });
    await expect(svc("select public.mcp_get_lead($1, $2) as r", [token, leadB])).rejects.toThrow(/not_found/);
    const lead = await svc<{ timeline: Json[] }>("select public.mcp_get_lead($1, $2) as r", [token, leadA]);
    expect(lead.timeline.some((t) => t.text === "Wants a garden")).toBe(true);
    const team = await svc<Json[]>("select public.mcp_team($1) as r", [token]);
    expect(team.map((t) => t.name)).not.toContain("Other");
  });

  it("searches literally, by phone digits, and caps the page size", async () => {
    expect((await svc<{ total: number }>("select public.mcp_search_leads($1, '100%') as r", [token])).total).toBe(1);
    expect((await svc<{ total: number }>("select public.mcp_search_leads($1, '1000') as r", [token])).total).toBe(0);
    expect((await svc<{ total: number }>("select public.mcp_search_leads($1, '98765 43210') as r", [token])).total).toBe(1);
    expect((await svc<{ pageSize: number }>("select public.mcp_search_leads($1, p_page_size => 500) as r", [token])).pageSize).toBe(100);
    const fus = await svc<{ total: number }>("select public.mcp_list_follow_ups($1, 'all_pending') as r", [token]);
    expect(fus.total).toBeGreaterThanOrEqual(0);
    const stats = await svc<{ total: number; groups: Json[] }>("select public.mcp_lead_stats($1, null, null, 'owner') as r", [token]);
    expect(stats.total).toBe(1);
    expect(stats.groups[0]).toMatchObject({ key: "Chitra", total: 1 });
  });

  it("keeps sections apart: projects need the module, money needs finance", async () => {
    await expect(svc("select public.mcp_list_projects($1) as r", [leadsOnly])).rejects.toThrow(/section_not_allowed/);
    await expect(svc("select public.mcp_finance($1) as r", [noFinance])).rejects.toThrow(/section_not_allowed/);
    const withMoney = await svc<Json>("select public.mcp_get_project($1, $2) as r", [token, project]);
    expect(withMoney.money).toBeTruthy();
    const code = withMoney.code as string;
    const byCode = await svc<Json>("select public.mcp_get_project($1, $2) as r", [noFinance, code.toLowerCase()]);
    expect(byCode.id).toBe(project);
    expect(byCode.money).toBeUndefined();
  });

  it("lists and opens files, hiding payment proofs without finance and archived ones always", async () => {
    const add = async (folder: string, name: string) => {
      const path = await recordObject(db, `${project}/${randomUUID()}.pdf`, 1200, "application/pdf", { bucket: "projects" as never });
      return (await asUser(db, admin, async (tx) => (await one<{ r: { file_id: string } }>(tx,
        "select public.register_project_file($1, $2, $3, null, null, null, null) as r", [folder, path, name])).r)).file_id;
    };
    const boqFile = await add(boq, "BOQ R1.pdf");
    const proofFile = await add(proofs, "Receipt.pdf");

    const all = await svc<{ items: Json[] }>("select public.mcp_project_files($1, $2) as r", [token, project]);
    expect(all.items.map((f) => f.name).sort()).toEqual(["BOQ R1.pdf", "Receipt.pdf"]);
    const limited = await svc<{ items: Json[]; folders: Json[] }>("select public.mcp_project_files($1, $2) as r", [noFinance, project]);
    expect(limited.items.map((f) => f.name)).toEqual(["BOQ R1.pdf"]);
    expect(limited.folders.map((f) => f.id)).not.toContain(proofs);
    await expect(svc("select public.mcp_file_version($1, $2) as r", [noFinance, proofFile])).rejects.toThrow(/not_found/);

    const v = await svc<Json>("select public.mcp_file_version($1, $2) as r", [token, boqFile]);
    expect(v).toMatchObject({ name: "BOQ R1.pdf", mime_type: "application/pdf", version: 1, file_link_minutes: 15 });
    expect(String(v.storage_path)).toContain(project);

    const search = await svc<{ total: number }>("select public.mcp_search_files($1, 'boq') as r", [token]);
    expect(search.total).toBe(1);

    await db.query("update public.project_folders set archived_at = now() where id = $1", [boq]);
    expect((await svc<{ items: Json[] }>("select public.mcp_project_files($1, $2) as r", [token, project])).items.map((f) => f.name)).toEqual(["Receipt.pdf"]);
    await expect(svc("select public.mcp_file_version($1, $2) as r", [token, boqFile])).rejects.toThrow(/not_found/);
    await db.query("update public.project_folders set archived_at = null where id = $1", [boq]);
  });

  it("keeps capital and expenses apart in exact totals", async () => {
    const group = (await one<{ finance_group_id: string }>(db, "select finance_group_id from public.companies where id = $1", [gardens])).finance_group_id;
    let cat = await one<{ id: string }>(db, "select id from public.expense_categories where finance_group_id = $1 and archived_at is null order by name limit 1", [group]);
    if (!cat) cat = await one<{ id: string }>(db, "insert into public.expense_categories (finance_group_id, name, normalized_name) values ($1, 'Rent', 'rent') returning id", [group]);
    await db.query("insert into public.expenses (company_id, category_id, category, amount, expense_date, created_by) values ($1, $2, 'x', 1000.10, current_date, $3), ($1, $2, 'x', 0.20, current_date, $3)", [gardens, cat.id, account]);
    await db.query("insert into public.capital_entries (company_id, contributor, amount, entry_date, created_by) values ($1, 'Owner', 50000, current_date, $2)", [gardens, account]);
    const fin = await svc<Json>("select public.mcp_finance($1) as r", [token]);
    // Summed as numeric in Postgres: exactly 1000.30, not a float sum like 1000.3000000000001.
    expect(fin.expenses_in_range).toBe(1000.3);
    expect(Number(fin.capital_total_all_time)).toBe(50000);
    const entries = await svc<{ total: number }>("select public.mcp_list_finance_entries($1, 'expense') as r", [token]);
    expect(entries.total).toBe(2);
  });
});
