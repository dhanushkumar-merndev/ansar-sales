import { beforeAll, describe, expect, it } from "vitest";
import { asUser, createCompany, createDb, createLead, createUser, one, rows, type Db } from "./harness";

// 20261008006800_lead_views: list_leads' p_view ('stage' / 'won' / 'lost'), also in the range summary and reassign.

let db: Db;
let admin: string, bdmA: string, bdmB: string;
let leads: Record<string, string>;

type Page = { total: number; items: { id: string }[] };
const list = (uid: string, view: string | null, extra: Record<string, unknown> = {}) =>
  asUser(db, uid, async (tx) => (await one<{ r: Page }>(tx,
    "select public.list_leads(p_view => $1, p_limit => 100, p_search => $2) as r", [view, extra.search ?? null])).r);
const ids = (p: Page) => new Set(p.items.map((i) => i.id));
const setStage = (uid: string, lead: string, stage: string) => asUser(db, uid, (tx) => tx.query("update public.leads set stage_id = $2 where id = $1", [lead, stage]));

beforeAll(async () => {
  db = await createDb();
  const gardens = await createCompany(db, "Star Gardens");
  await db.query("update public.companies set features = array['projects'] where id = $1", [gardens]);
  admin = await createUser(db, "lv_admin", "admin", "Admin", gardens);
  bdmA = await createUser(db, "lv_a", "sales", "Asha", gardens);
  bdmB = await createUser(db, "lv_b", "sales", "Bala", gardens);
  const stages = await rows<{ id: string; kind: string }>(db,
    "select id, kind::text from public.pipeline_stages where company_id = $1 and archived_at is null order by position", [gardens]);
  const open = stages.filter((s) => s.kind === "open");
  const won = stages.find((s) => s.kind === "won")!;
  const lost = stages.find((s) => s.kind === "lost")!;

  leads = {
    fresh: await createLead(db, bdmA, { name: "Fresh lead" }),
    working: await createLead(db, bdmA, { name: "Working lead" }),
    inPipeline: await createLead(db, bdmA, { name: "Pipeline lead" }),
    withProject: await createLead(db, bdmA, { name: "Project lead" }),
    won: await createLead(db, bdmA, { name: "Won lead" }),
    lost: await createLead(db, bdmA, { name: "Lost lead" }),
    otherBdm: await createLead(db, bdmB, { name: "Bala lead" }),
  };
  await setStage(bdmA, leads.working, open[1].id);
  await setStage(bdmA, leads.won, won.id);
  await setStage(bdmA, leads.lost, lost.id);
  await asUser(db, bdmA, (tx) => tx.query("select public.set_lead_in_pipeline($1, true)", [leads.inPipeline]));
  await asUser(db, admin, (tx) => tx.query(
    `select public.create_project(p_name => 'P', p_client_name => 'P', p_start => '2026-10-01', p_end => '2026-10-31',
       p_lead_id => $1, p_contract_value => 1000, p_members => '[]'::jsonb, p_phases => '[]'::jsonb)`, [leads.withProject]));
});

describe("lead list views", () => {
  it("without a view lists every lead, as before", async () => {
    const all = ids(await list(admin, null));
    for (const id of Object.values(leads)) expect(all.has(id)).toBe(true);
  });

  it("'stage' leaves out won, lost and Pipeline leads (pipeline button or project)", async () => {
    const r = await list(admin, "stage");
    expect(ids(r)).toEqual(new Set([leads.fresh, leads.working, leads.otherBdm]));
    expect(r.total).toBe(3);
  });

  it("'stage' hides project leads for Sales too, and keeps Sales scope", async () => {
    expect(ids(await list(bdmA, "stage"))).toEqual(new Set([leads.fresh, leads.working]));
    expect(ids(await list(bdmB, "stage"))).toEqual(new Set([leads.otherBdm]));
  });

  it("'won' and 'lost' list only those leads", async () => {
    // create_project moves its lead to the Won stage.
    expect(ids(await list(admin, "won"))).toEqual(new Set([leads.won, leads.withProject]));
    expect(ids(await list(admin, "lost"))).toEqual(new Set([leads.lost]));
    expect((await list(bdmB, "won")).total).toBe(0);
  });

  it("combines with search", async () => {
    expect(ids(await list(admin, "stage", { search: "lead" })).size).toBe(3);
    expect((await list(admin, "stage", { search: "Won" })).total).toBe(0);
  });

  it("rejects an unknown view", async () => {
    await expect(list(admin, "open")).rejects.toThrow(/invalid_view/);
  });

  it("the Sl No range summary counts the same rows", async () => {
    const r = await asUser(db, admin, async (tx) => (await one<{ r: { count: number } }>(tx,
      "select public.lead_range_summary(p_view => 'stage', p_from => 1, p_to => 100) as r")).r);
    expect(r.count).toBe(3);
  });

  it("reassigning a range uses the view too", async () => {
    const preview = await asUser(db, admin, async (tx) => (await one<{ r: { count: number } }>(tx,
      "select public.reassign_lead_range(p_view => 'won', p_from => 1, p_to => 100, p_new_owner_id => $1) as r", [bdmB])).r);
    expect(preview.count).toBe(2);
  });

  it("a project lead stays out of 'stage' even back in an open stage", async () => {
    const open = await one<{ id: string }>(db,
      "select s.id from public.pipeline_stages s join public.leads l on l.company_id = s.company_id where l.id = $1 and s.kind = 'open' and s.archived_at is null order by s.position limit 1",
      [leads.withProject]);
    await db.query("update public.leads set stage_id = $2 where id = $1", [leads.withProject, open.id]);
    expect(ids(await list(admin, "stage")).has(leads.withProject)).toBe(false);
  });
});
