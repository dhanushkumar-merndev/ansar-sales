import { beforeAll, describe, expect, it } from "vitest";
import { asUser, createCompany, createDb, createLead, createUser, one, type Db } from "./harness";

// 20261008006900_pipeline_board + 20261008007000_pipeline_board_follows_stage:
// projects companies' board (Qualified → Proposal → Follow Up → Closing) follows each lead's stage; nobody drags.

let db: Db;
let gardens: string, admin: string, bdmA: string, bdmB: string;
const stage: Record<string, string> = {};
const lead: Record<string, string> = {};

type Column = { total: number; items: { id: string; step: string }[] };
type Board = Record<"qualified" | "proposal" | "follow_up" | "closing", Column>;

const board = (uid: string, owner: string | null = null) =>
  asUser(db, uid, async (tx) => (await one<{ r: Board }>(tx, "select public.pipeline_board(p_owner_id => $1) as r", [owner])).r);
const ids = (c: Column) => c.items.map((i) => i.id).sort();
const stepOf = async (uid: string, id: string) =>
  asUser(db, uid, async (tx) => (await one<{ r: { items: { id: string; step: string }[] } }>(tx,
    "select public.list_pipeline(p_limit => 100) as r")).r.items.find((i) => i.id === id)?.step);
const setStage = (uid: string, id: string, s: string) =>
  asUser(db, uid, (tx) => tx.query("update public.leads set stage_id = $2 where id = $1", [id, s]));

beforeAll(async () => {
  db = await createDb();
  gardens = await createCompany(db, "Gardens test");
  await db.query("update public.companies set features = array['projects'] where id = $1", [gardens]);
  admin = await createUser(db, "pb_admin", "admin", "Admin", gardens);
  bdmA = await createUser(db, "pb_a", "sales", "Asha", gardens);
  bdmB = await createUser(db, "pb_b", "sales", "Bala", gardens);

  // The Star Gardens set-up from 7000: board columns live on the stages.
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
  await asUser(db, bdmA, (tx) => tx.query("select public.set_lead_lost($1, $2, 'price')", [lead.lost, stage.Lost]));
  await make("project", bdmB, "Contacted", false);
  await asUser(db, admin, (tx) => tx.query(
    `select public.create_project(p_name => 'Hari', p_client_name => 'Hari', p_start => '2026-10-01', p_end => '2026-10-31',
       p_lead_id => $1, p_contract_value => 100000, p_members => '[]'::jsonb,
       p_phases => '[{"category":"Design","name":"Layout","color":"emerald","planned_start":"2026-10-01","deadline":"2026-10-05"}]'::jsonb)`,
    [lead.project]));
});

describe("pipeline board follows the stage", () => {
  it("puts each pipeline lead in the column of its stage; won leads and projects in Closing", async () => {
    const b = await board(admin);
    expect(ids(b.qualified)).toEqual([lead.qualified]);
    expect(ids(b.proposal)).toEqual([lead.proposal]);
    expect(ids(b.follow_up)).toEqual([lead.followUp]);
    expect(ids(b.closing)).toEqual([lead.won, lead.project].sort());
    expect(b.closing.items.every((i) => i.step === "closing")).toBe(true);
  });

  it("lists New, Contacted and Lost leads below the board, and leaves out leads not added", async () => {
    expect(await stepOf(admin, lead.fresh)).toBe("new");
    expect(await stepOf(admin, lead.called)).toBe("contacted");
    expect(await stepOf(admin, lead.lost)).toBe("lost");
    expect(await stepOf(admin, lead.notAdded)).toBeUndefined();
    const s = await asUser(db, admin, async (tx) => (await one<{ r: { steps: Record<string, number> } }>(tx, "select public.pipeline_summary() as r")).r);
    expect(s.steps).toMatchObject({ new: 1, contacted: 1, qualified: 1, proposal: 1, follow_up: 1, closing: 2, project: 0, lost: 1 });
  });

  it("moves the card as soon as the salesperson changes the stage", async () => {
    await setStage(bdmA, lead.qualified, stage["Proposal sent"]);
    const b = await board(admin);
    expect(ids(b.proposal)).toEqual([lead.qualified, lead.proposal].sort());
    expect(b.qualified.total).toBe(0);
  });

  it("keeps Sales to their own leads", async () => {
    const b = await board(bdmA, bdmB);
    const all = Object.values(b).flatMap((c) => c.items.map((i) => i.id));
    expect(all.sort()).toEqual([lead.qualified, lead.proposal].sort());
  });

  it("no longer has the drag function", async () => {
    const r = await one<{ n: number }>(db, "select count(*)::int as n from pg_proc where proname = 'set_lead_pipeline_column'");
    expect(r.n).toBe(0);
  });
});
