import { beforeAll, describe, expect, it } from "vitest";
import { asUser, createCompany, createDb, createLead, createUser, one, rows, stageId, type Db } from "./harness";

// 20261008006400_pipeline_view: the simplified journey per lead, lost reasons, and the graph counts.

let db: Db;
let gardens: string;
let admin: string, bdmA: string, bdmB: string;

const phases = [
  { category: "Design", name: "Layout", color: "emerald", planned_start: "2026-10-01", deadline: "2026-10-05" },
  { category: "BOQ", name: "BOQ — R2", color: "violet", planned_start: "2026-10-06", deadline: "2026-10-08" },
  { category: "Execution", name: "Execution", color: "amber", planned_start: "2026-10-10", deadline: "2026-10-30" },
];

type Summary = { total: number; steps: Record<string, number>; lost_reasons: { reason: string; count: number }[]; project_steps: { step: string; count: number }[] };
type Page = { total: number; items: { id: string; step: string; lost_reason: string | null; lost_note: string | null; project: { step: string; phase: string; done: number; total: number } | null }[] };

const summary = (uid: string, args: Record<string, unknown> = {}) =>
  asUser(db, uid, async (tx) => (await one<{ r: Summary }>(tx, "select public.pipeline_summary(p_owner_id => $1) as r", [args.owner ?? null])).r);
const page = (uid: string, args: { step?: string; reason?: string; projectStep?: string; search?: string; limit?: number; offset?: number } = {}) =>
  asUser(db, uid, async (tx) => (await one<{ r: Page }>(tx,
    "select public.list_pipeline(p_step => $1, p_lost_reason => $2, p_project_step => $3, p_search => $4, p_limit => $5, p_offset => $6) as r",
    [args.step ?? null, args.reason ?? null, args.projectStep ?? null, args.search ?? null, args.limit ?? 20, args.offset ?? 0])).r);
const setStage = (uid: string, lead: string, stage: string) => asUser(db, uid, (tx) => tx.query("update public.leads set stage_id = $2 where id = $1", [lead, stage]));

let leads: Record<string, string>;

beforeAll(async () => {
  db = await createDb();
  gardens = await createCompany(db, "Star Gardens");
  await db.query("update public.companies set features = array['projects'] where id = $1", [gardens]);
  admin = await createUser(db, "pv_admin", "admin", "Admin", gardens);
  bdmA = await createUser(db, "pv_a", "sales", "Asha", gardens);
  bdmB = await createUser(db, "pv_b", "sales", "Bala", gardens);
  const stages = await rows<{ id: string; name: string; kind: string }>(db,
    "select id, name, kind::text from public.pipeline_stages where company_id = $1 and archived_at is null order by position", [gardens]);
  const open = stages.filter((s) => s.kind === "open");
  const lost = stages.find((s) => s.kind === "lost")!;

  leads = {
    fresh: await createLead(db, bdmA, { name: "Fresh lead" }),
    contacted: await createLead(db, bdmA, { name: "Called once" }),
    followUp: await createLead(db, bdmA, { name: "Call back Monday", followUpAt: new Date(Date.now() + 86_400_000).toISOString() }),
    lost: await createLead(db, bdmA, { name: "Too pricey" }),
    qualified: await createLead(db, bdmA, { name: "Wants a quote" }),
    project: await createLead(db, bdmB, { name: "Hari residence" }),
  };
  await setStage(bdmA, leads.contacted, open[1].id);
  await setStage(bdmA, leads.followUp, open[1].id);
  await asUser(db, bdmA, (tx) => tx.query("select public.set_lead_lost($1, $2, 'price', '  Budget was half  ')", [leads.lost, lost.id]));
  await asUser(db, bdmA, (tx) => tx.query("select public.handoff_lead($1, 'Interested')", [leads.qualified]));
  const project = await asUser(db, admin, async (tx) => (await one<{ id: string }>(tx,
    `select public.create_project(p_name => 'Hari', p_client_name => 'Hari', p_start => '2026-10-01', p_end => '2026-10-31',
       p_lead_id => $1, p_contract_value => 100000, p_members => '[]'::jsonb, p_phases => $2::jsonb) as id`,
    [leads.project, JSON.stringify(phases)])).id);
  await db.query("update public.project_phases set status = 'done' where project_id = $1 and name = 'Layout'", [project]);
});

describe("pipeline steps", () => {
  it("derives one step per lead for the admin", async () => {
    const r = await page(admin, { limit: 100 });
    const step = Object.fromEntries(r.items.map((i) => [i.id, i.step]));
    expect(step[leads.fresh]).toBe("new");
    expect(step[leads.contacted]).toBe("contacted");
    expect(step[leads.followUp]).toBe("follow_up");
    expect(step[leads.lost]).toBe("lost");
    expect(step[leads.qualified]).toBe("qualified");
    expect(step[leads.project]).toBe("project");
    const p = r.items.find((i) => i.id === leads.project)!.project!;
    expect(p).toMatchObject({ step: "BOQ", phase: "BOQ — R2", done: 1, total: 3 });
  });

  it("keeps the lost reason and its note, and writes it to the timeline", async () => {
    const r = await page(admin, { step: "lost" });
    expect(r.items).toEqual([expect.objectContaining({ id: leads.lost, lost_reason: "price", lost_note: "Budget was half" })]);
    const notes = await rows<{ body: string }>(db, "select body from public.lead_activities where lead_id = $1 and type = 'note'", [leads.lost]);
    expect(notes.map((n) => n.body)).toContain("Lost reason: Price — Budget was half");
  });

  it("counts steps, lost reasons and project phases for the graph", async () => {
    const s = await summary(admin);
    expect(s.total).toBe(6);
    expect(s.steps).toEqual({ new: 1, contacted: 1, follow_up: 1, qualified: 1, project: 1, lost: 1 });
    expect(s.lost_reasons).toEqual([{ reason: "price", count: 1 }]);
    expect(s.project_steps).toEqual([{ step: "BOQ", count: 1 }]);
  });

  it("limits Sales to their own leads, even when they ask for someone else's", async () => {
    const a = await summary(bdmA, { owner: bdmB });
    expect(a.total).toBe(5);
    expect(a.steps.project).toBe(0);
    const b = await page(bdmB);
    expect(b.items.map((i) => i.id)).toEqual([leads.project]);
  });

  it("filters, searches and pages on the server", async () => {
    expect((await page(admin, { search: "pricey" })).items.map((i) => i.id)).toEqual([leads.lost]);
    expect((await page(admin, { reason: "price" })).total).toBe(1);
    expect((await page(admin, { projectStep: "BOQ" })).items.map((i) => i.id)).toEqual([leads.project]);
    const first = await page(admin, { limit: 4 });
    const second = await page(admin, { limit: 4, offset: 4 });
    expect(first.total).toBe(6);
    expect(first.items).toHaveLength(4);
    expect(second.items).toHaveLength(2);
    expect(new Set([...first.items, ...second.items].map((i) => i.id)).size).toBe(6);
    await expect(page(admin, { limit: 101 })).rejects.toThrow(/invalid_limit/);
    await expect(page(admin, { step: "nope" })).rejects.toThrow(/invalid_step/);
  });

  it("drops the reason when a lost lead is reopened", async () => {
    await setStage(bdmA, leads.lost, await stageId(db, "Contacted", gardens));
    const l = await one<{ lost_reason: string | null; lost_note: string | null }>(db, "select lost_reason, lost_note from public.leads where id = $1", [leads.lost]);
    expect(l).toEqual({ lost_reason: null, lost_note: null });
  });

  it("refuses bad reasons, non-lost stages and other people's leads", async () => {
    const lost = await stageId(db, "Lost", gardens);
    await expect(asUser(db, bdmA, (tx) => tx.query("select public.set_lead_lost($1, $2, 'meh')", [leads.fresh, lost]))).rejects.toThrow(/invalid_lost_reason/);
    const contacted = await stageId(db, "Contacted", gardens);
    await expect(asUser(db, bdmA, (tx) => tx.query("select public.set_lead_lost($1, $2, 'price')", [leads.fresh, contacted])))
      .rejects.toThrow(/invalid_stage/);
    await expect(asUser(db, bdmB, (tx) => tx.query("select public.set_lead_lost($1, $2, 'price')", [leads.fresh, lost]))).rejects.toThrow(/forbidden/);
  });
});
