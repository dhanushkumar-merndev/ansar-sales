import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createCompany, createDb, createLead, createUser, one, type Db } from "./harness";

// 20261008007200_mcp_pipeline: the Pipeline page through a ChatGPT link, with the same steps as the page.

let db: Db;
let gardens: string, plain: string, admin: string, bdmA: string, bdmB: string, plainAdmin: string;
let token: string, leadsOnly: string, plainToken: string;
const stage: Record<string, string> = {};
const lead: Record<string, string> = {};

type Json = Record<string, unknown>;
type Summary = { on_pipeline: number; columns: { column: string; count: number }[]; lost_reasons: { reason: string; count: number }[]; project_steps?: Json[] };
type Page = { summary: Summary; items: Json[]; total: number; hasNextPage: boolean };
const svc = <T = Json>(sql: string, params: unknown[] = []) => asService(db, async (tx) => (await one<{ r: T }>(tx, sql, params)).r);
const pipeline = (t: string, args: Record<string, unknown> = {}) => {
  const keys = Object.keys(args);
  const named = keys.map((k, i) => `p_${k} => $${i + 2}`).join(", ");
  return svc<Page>(`select public.mcp_pipeline($1${named ? `, ${named}` : ""}) as r`, [t, ...keys.map((k) => args[k])]);
};
const counts = (s: Summary) => Object.fromEntries(s.columns.map((c) => [c.column, c.count]));
const setStage = (uid: string, id: string, s: string) =>
  asUser(db, uid, (tx) => tx.query("update public.leads set stage_id = $2 where id = $1", [id, s]));

beforeAll(async () => {
  db = await createDb();
  gardens = await createCompany(db, "Gardens MCP");
  plain = await createCompany(db, "Plain MCP");
  await db.query("update public.companies set features = array['projects'] where id = $1", [gardens]);
  admin = await createUser(db, "mp_admin", "admin", "Admin", gardens);
  bdmA = await createUser(db, "mp_a", "sales", "Asha", gardens);
  bdmB = await createUser(db, "mp_b", "sales", "Bala", gardens);
  plainAdmin = await createUser(db, "mp_plain", "admin", "Plain", plain);

  // Star Gardens' set-up from 7000.
  await db.query("update public.pipeline_stages set name = 'Qualified' where company_id = $1 and name = 'Interested'", [gardens]);
  await db.query("insert into public.pipeline_stages (company_id, name, position, kind, color) values ($1, 'Follow up', 50, 'open', 'amber')", [gardens]);
  await db.query(`update public.pipeline_stages set board_column = case name
      when 'Qualified' then 'qualified' when 'Proposal sent' then 'proposal' when 'Follow up' then 'follow_up' when 'Won' then 'closing' end
    where company_id = $1`, [gardens]);
  for (const r of (await db.query<{ id: string; name: string }>(
    "select id, name from public.pipeline_stages where company_id = $1 and archived_at is null", [gardens])).rows) stage[r.name] = r.id;

  const make = async (key: string, owner: string, stageName: string | null, onPipeline = true) => {
    lead[key] = await createLead(db, owner, { name: key });
    if (stageName) await setStage(owner, lead[key], stage[stageName]);
    if (onPipeline) await asUser(db, owner, (tx) => tx.query("select public.set_lead_in_pipeline($1, true)", [lead[key]]));
  };
  await make("fresh", bdmA, null);
  await make("called", bdmA, "Contacted");
  await make("qualified", bdmA, "Qualified");
  await make("proposal", bdmA, "Proposal sent");
  await make("followUp", bdmB, "Follow up");
  await make("won", bdmB, "Won");
  await make("notAdded", bdmA, "Proposal sent", false);
  await make("lost", bdmA, null);
  await asUser(db, bdmA, (tx) => tx.query("select public.set_lead_lost($1, $2, 'price', 'Too costly')", [lead.lost, stage.Lost]));
  await make("project", bdmB, "Contacted", false);
  await asUser(db, admin, (tx) => tx.query(
    `select public.create_project(p_name => 'Hari', p_client_name => 'Hari', p_start => '2026-10-01', p_end => '2026-10-31',
       p_lead_id => $1, p_contract_value => 100000, p_members => '[]'::jsonb,
       p_phases => '[{"category":"Design","name":"Layout","color":"emerald","planned_start":"2026-10-01","deadline":"2026-10-05"}]'::jsonb)`,
    [lead.project]));
  lead.plainOne = await createLead(db, plainAdmin, { name: "plainOne" });

  const link = async (uid: string, sections: string[]) => asUser(db, uid, async (tx) => (await one<{ r: { token: string } }>(tx,
    "select public.create_mcp_link('ChatGPT', $1::text[], 90, 60, 15, false) as r", [sections])).r.token);
  token = await link(admin, ["leads", "projects"]);
  leadsOnly = await link(admin, ["leads"]);
  plainToken = await link(plainAdmin, ["leads"]);
});

describe("pipeline through a ChatGPT link", () => {
  it("counts the same columns as the Pipeline page", async () => {
    const page = await asUser(db, admin, async (tx) => (await one<{ r: { total: number; steps: Record<string, number>; lost_reasons: { reason: string; count: number }[] } }>(tx,
      "select public.pipeline_summary() as r")).r);
    const p = await pipeline(token);
    expect(p.summary.on_pipeline).toBe(page.total);
    expect(counts(p.summary)).toEqual({
      New: page.steps.new, Contacted: page.steps.contacted, Qualified: page.steps.qualified, Proposal: page.steps.proposal,
      "Follow Up": page.steps.follow_up, Closing: page.steps.closing, Lost: page.steps.lost,
    });
    expect(counts(p.summary)).toEqual({ New: 1, Contacted: 1, Qualified: 1, Proposal: 1, "Follow Up": 1, Closing: 2, Lost: 1 });
    expect(p.summary.lost_reasons).toEqual([{ reason: "Price", count: 1 }]);
    expect(p.total).toBe(8);
    expect(p.items.map((i) => i.name)).not.toContain("notAdded");
  });

  it("filters by column (key or label), owner, lost reason and search", async () => {
    expect((await pipeline(token, { column: "Proposal" })).items.map((i) => i.name)).toEqual(["proposal"]);
    expect((await pipeline(token, { column: "follow up" })).items.map((i) => i.name)).toEqual(["followUp"]);
    const closing = await pipeline(token, { column: "closing", owner: "bala" });
    expect(closing.items.map((i) => i.name).sort()).toEqual(["project", "won"]);
    expect(closing.summary.on_pipeline).toBe(3); // Bala's: followUp, won, project
    const lost = await pipeline(token, { lost_reason: "price" });
    expect(lost.items).toEqual([expect.objectContaining({ name: "lost", column: "Lost", lost_reason: "Price", lost_note: "Too costly", owner: "Asha" })]);
    expect((await pipeline(token, { query: "qualif" })).items.map((i) => i.name)).toEqual(["qualified"]);
    await expect(pipeline(token, { column: "In project" })).rejects.toThrow(/invalid_column/); // not a column with projects
    await expect(pipeline(token, { lost_reason: "weather" })).rejects.toThrow(/invalid_lost_reason/);
  });

  it("shows project progress only to links that can read projects", async () => {
    const withProjects = (await pipeline(token, { query: "project" })).items[0];
    expect(withProjects.project).toMatchObject({ status: "active", step: "Design", current_phase: "Layout", phases_done: 0, phases_total: 1 });
    const leads = await pipeline(leadsOnly, { query: "project" });
    expect(leads.items[0].column).toBe("Closing");
    expect(leads.items[0]).not.toHaveProperty("project");
    expect(leads.summary).toHaveProperty("project_steps"); // counts only, no project details
  });

  it("puts the pipeline on lead search, lead details and the overview", async () => {
    const found = await svc<{ items: Json[] }>("select public.mcp_search_leads($1, p_query => 'notAdded') as r", [token]);
    expect(found.items[0].pipeline).toEqual({ on_pipeline: false });
    const q = await svc<Json>("select public.mcp_get_lead($1, $2) as r", [token, lead.qualified]);
    expect(q.pipeline).toEqual({ on_pipeline: true, column: "Qualified" });
    const l = await svc<Json>("select public.mcp_get_lead($1, $2) as r", [token, lead.lost]);
    expect(l).toMatchObject({ pipeline: { on_pipeline: true, column: "Lost" }, lost_reason: "Price", lost_note: "Too costly" });
    const p = await svc<Json>("select public.mcp_get_lead($1, $2) as r", [token, lead.project]);
    expect(p.pipeline).toEqual({ on_pipeline: true, column: "Closing" });

    const o = await svc<{ pipeline: Summary; leads: Json }>("select public.mcp_overview($1) as r", [token]);
    expect(o.pipeline.on_pipeline).toBe(8);
    expect(o.leads).toBeTruthy();
  });

  it("uses the journey steps in companies without projects, and stays in the link's company", async () => {
    const p = await pipeline(plainToken);
    expect(p.summary.columns.map((c) => c.column)).toEqual(["New", "Contacted", "Follow Up", "Qualified", "In project", "Lost"]);
    expect(p.items.map((i) => i.name)).toEqual(["plainOne"]);
    expect((await svc<Json>("select public.mcp_get_lead($1, $2) as r", [plainToken, lead.plainOne])).pipeline)
      .toEqual({ on_pipeline: true, column: "New" });
    await expect(svc("select public.mcp_get_lead($1, $2) as r", [plainToken, lead.qualified])).rejects.toThrow(/not_found/);
  });

  it("is for the MCP route only", async () => {
    await expect(asUser(db, admin, (tx) => tx.query("select public.mcp_pipeline($1)", [token]))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, admin, (tx) => tx.query("select * from private.mcp_pipeline_rows($1)", [gardens]))).rejects.toThrow(/permission denied/);
  });
});
