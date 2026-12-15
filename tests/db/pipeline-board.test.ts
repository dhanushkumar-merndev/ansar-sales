import { beforeAll, describe, expect, it } from "vitest";
import { asUser, createCompany, createDb, createLead, createUser, one, rows, type Db } from "./harness";

// 20261008006900_pipeline_board: Qualified → Proposal → Follow Up → Closing, moved by hand (projects module).

let db: Db;
let admin: string, bdmA: string, bdmB: string;
let leadA: string, leadB: string, lostLead: string, offLead: string;

type Column = { total: number; items: { id: string; step: string }[] };
type Board = Record<"qualified" | "proposal" | "follow_up" | "closing", Column>;

const board = (uid: string, owner: string | null = null) =>
  asUser(db, uid, async (tx) => (await one<{ r: Board }>(tx, "select public.pipeline_board(p_owner_id => $1) as r", [owner])).r);
const moveTo = (uid: string, lead: string, column: string) =>
  asUser(db, uid, (tx) => tx.query("select public.set_lead_pipeline_column($1, $2)", [lead, column]));
const addToPipeline = (uid: string, lead: string, on = true) =>
  asUser(db, uid, (tx) => tx.query("select public.set_lead_in_pipeline($1, $2)", [lead, on]));

beforeAll(async () => {
  db = await createDb();
  const gardens = await createCompany(db, "Star Gardens");
  await db.query("update public.companies set features = array['projects'] where id = $1", [gardens]);
  admin = await createUser(db, "pb_admin", "admin", "Admin", gardens);
  bdmA = await createUser(db, "pb_a", "sales", "Asha", gardens);
  bdmB = await createUser(db, "pb_b", "sales", "Bala", gardens);

  leadA = await createLead(db, bdmA, { name: "Asha's lead" });
  leadB = await createLead(db, bdmB, { name: "Bala's lead" });
  lostLead = await createLead(db, bdmA, { name: "Lost one" });
  offLead = await createLead(db, bdmA, { name: "Not on the pipeline" });
  for (const l of [leadA, lostLead]) await addToPipeline(bdmA, l);
  await addToPipeline(bdmB, leadB);
  const lost = await one<{ id: string }>(db,
    "select id from public.pipeline_stages where company_id = $1 and kind = 'lost' and archived_at is null limit 1", [gardens]);
  await asUser(db, bdmA, (tx) => tx.query("select public.set_lead_lost($1, $2, 'price')", [lostLead, lost.id]));
});

describe("pipeline board", () => {
  it("starts every added lead in Qualified and keeps lost and unadded leads off the board", async () => {
    const b = await board(admin);
    expect(b.qualified.items.map((i) => i.id).sort()).toEqual([leadA, leadB].sort());
    expect(b.qualified.total).toBe(2);
    expect(b.proposal.total + b.follow_up.total + b.closing.total).toBe(0);
  });

  it("moves a lead between columns and writes each move to the timeline", async () => {
    await moveTo(bdmA, leadA, "proposal");
    await moveTo(bdmA, leadA, "closing");
    const b = await board(admin);
    expect(b.closing.items.map((i) => i.id)).toEqual([leadA]);
    expect(b.closing.items[0].step).toBe("closing");
    expect(b.qualified.total).toBe(1);
    const acts = await rows<{ meta: { changes: { Pipeline: { from: string; to: string } } } }>(db,
      "select meta from public.lead_activities where lead_id = $1 and type = 'lead_updated' and meta->'changes' ? 'Pipeline' order by created_at, id", [leadA]);
    expect(acts.map((a) => a.meta.changes.Pipeline)).toEqual([
      { from: "Qualified", to: "Proposal" },
      { from: "Proposal", to: "Closing" },
    ]);
    const summary = await asUser(db, admin, async (tx) => (await one<{ r: { steps: Record<string, number> } }>(tx, "select public.pipeline_summary() as r")).r);
    expect(summary.steps).toMatchObject({ qualified: 1, closing: 1, proposal: 0, lost: 1 });
  });

  it("keeps Sales to their own leads", async () => {
    const b = await board(bdmA, bdmB);
    const ids = Object.values(b).flatMap((c) => c.items.map((i) => i.id));
    expect(ids).toEqual([leadA]);
    await expect(moveTo(bdmA, leadB, "proposal")).rejects.toThrow();
  });

  it("refuses lost leads, leads off the pipeline and unknown columns", async () => {
    await expect(moveTo(bdmA, lostLead, "proposal")).rejects.toThrow(/pipeline_not_movable/);
    await expect(moveTo(bdmA, offLead, "proposal")).rejects.toThrow(/pipeline_not_movable/);
    await expect(moveTo(bdmA, leadA, "won")).rejects.toThrow(/invalid_step/);
  });

  it("forgets the column when a lead is taken off, so adding it again starts in Qualified", async () => {
    await addToPipeline(bdmA, leadA, false);
    await addToPipeline(bdmA, leadA, true);
    const b = await board(admin);
    expect(b.qualified.items.map((i) => i.id)).toContain(leadA);
    expect(b.closing.total).toBe(0);
  });
});
