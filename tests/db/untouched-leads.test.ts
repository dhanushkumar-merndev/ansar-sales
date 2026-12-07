import { beforeAll, describe, expect, it } from "vitest";
import { asUser, createCompany, createDb, createLead, createUser, one, rows, type Db } from "./harness";

// 20261008006600_untouched_new_leads: an alert when a lead is still "New" and nobody touched it for 3 days.

let db: Db;
let co: string;
let admin: string, bdmA: string, bdmB: string;
let open: string[];

type Msg = { payload: { count: number; team?: boolean; leads: { lead_id: string; name: string; owner?: string; days: number }[]; lead_id?: string }; lead_id: string | null };
const msgs = (uid: string) =>
  rows<Msg>(db, "select payload, lead_id from public.telegram_notifications where recipient_id = $1 and kind = 'lead_untouched' order by created_at, id", [uid]);
const bell = (uid: string) =>
  rows(db, "select id from public.app_notifications where recipient_id = $1 and kind = 'lead_untouched'", [uid]);
const clear = () => db.query("delete from public.telegram_notifications where kind = 'lead_untouched'");
/** A time in IST: tomorrow at `hour`, so every age below is measured past "now". */
const at = async (hour: number, minute = 0) =>
  (await one<{ t: string }>(db, "select ((now() at time zone 'Asia/Kolkata')::date + 1 + make_interval(hours => $1, mins => $2)) at time zone 'Asia/Kolkata' as t", [hour, minute])).t;
// Cron runs as the database owner, like here.
const run = async (t: string) => (await one<{ n: number }>(db, "select private.enqueue_untouched_leads($1::timestamptz) as n", [t])).n;
/** Moves a lead and its timeline back in time (no touch since). */
const age = async (lead: string, days: number) => {
  // created_at is protected by a trigger; the demo seeds turn triggers off the same way.
  await db.transaction(async (tx) => {
    await tx.query("set local session_replication_role = replica");
    await tx.query("update public.leads set created_at = now() - $2::numeric * interval '1 day' where id = $1", [lead, days]);
  });
  await db.query("update public.lead_activities set created_at = now() - $2::numeric * interval '1 day' where lead_id = $1", [lead, days]);
};
/** A timeline entry `daysAgo` days back (actor null = written by the system). Triggers off so the time sticks. */
const touch = (lead: string, actor: string | null, daysAgo: number) =>
  db.transaction(async (tx) => {
    await tx.query("set local session_replication_role = replica");
    await tx.query("insert into public.lead_activities (lead_id, actor_id, type, body, created_at) values ($1, $2, 'note', 'Called', now() - $3::numeric * interval '1 day')",
      [lead, actor, daysAgo]);
  });

beforeAll(async () => {
  db = await createDb();
  co = await createCompany(db, "Untouched Co");
  admin = await createUser(db, "ut_admin", "admin", "Admin", co);
  bdmA = await createUser(db, "ut_a", "sales", "Asha", co);
  bdmB = await createUser(db, "ut_b", "sales", "Bala", co);
  let chat = 7100;
  for (const u of [admin, bdmA, bdmB]) await db.query("insert into public.telegram_connections (user_id, chat_id) values ($1, $2)", [u, chat++]);
  open = (await rows<{ id: string }>(db,
    "select id from public.pipeline_stages where company_id = $1 and archived_at is null and kind = 'open' order by position, id", [co])).map((r) => r.id);
});

describe("untouched new leads", () => {
  it("alerts the owner and the admins once a New lead has been left for 3 days", async () => {
    const stale = await createLead(db, bdmA, { name: "Left alone" });
    const fresh = await createLead(db, bdmA, { name: "Called yesterday" });
    const young = await createLead(db, bdmA, { name: "Came in today" });
    const moved = await createLead(db, bdmA, { name: "Already contacted" });
    await age(stale, 4);
    await age(fresh, 5);
    await touch(fresh, bdmA, 1);
    await age(moved, 6);
    await db.query("update public.leads set stage_id = $2 where id = $1", [moved, open[1]]);
    void young;

    expect(await run(await at(10))).toBeGreaterThan(0);
    const mine = await msgs(bdmA);
    expect(mine).toHaveLength(1);
    expect(mine[0].payload.count).toBe(1);
    expect(mine[0].payload.leads.map((l) => l.name)).toEqual(["Left alone"]);
    expect(mine[0].payload.leads[0].days).toBeGreaterThanOrEqual(4);
    expect(mine[0].lead_id).toBe(stale); // the claim rechecks the owner can still open it
    expect(await bell(bdmA)).toHaveLength(1);

    const team = await msgs(admin);
    expect(team).toHaveLength(1);
    expect(team[0].payload).toMatchObject({ team: true, count: 1 });
    expect(team[0].payload.leads[0]).toMatchObject({ name: "Left alone", owner: "Asha" });
    expect(await msgs(bdmB)).toEqual([]);
  });

  it("doesn't repeat until the lead is touched and left again", async () => {
    await clear();
    expect(await run(await at(10, 15))).toBe(0);
    expect(await msgs(bdmA)).toEqual([]);

    const lead = (await one<{ id: string }>(db, "select id from public.leads where name = 'Left alone'")).id;
    await touch(lead, bdmA, 3.5); // touched, then left for 3+ days again
    await run(await at(11));
    expect((await msgs(bdmA)).map((m) => m.payload.leads[0].name)).toEqual(["Left alone"]);
  });

  it("ignores system entries and stays quiet at night (those leads come in the morning)", async () => {
    await clear();
    const lead = await createLead(db, bdmB, { name: "Facebook form" });
    await age(lead, 4);
    await touch(lead, null, 0.1); // form answers written by the system: not a touch
    expect(await run(await at(22))).toBe(0);
    expect(await run(await at(7))).toBe(0);
    expect(await msgs(bdmB)).toEqual([]);
    await run(await at(9));
    expect((await msgs(bdmB)).map((m) => m.payload.leads[0].name)).toEqual(["Facebook form"]);
  });

  it("sends one list per owner, and admins' own leads only in the team summary", async () => {
    await clear();
    const names = ["One", "Two", "Three"];
    for (const name of names) await age(await createLead(db, bdmB, { name }), 3.2 + names.indexOf(name));
    await age(await createLead(db, admin, { name: "Admin's own" }), 4);
    await run(await at(12));

    const list = await msgs(bdmB);
    expect(list).toHaveLength(1);
    expect(list[0].payload.count).toBe(3);
    expect(list[0].payload.leads.map((l) => l.name)).toEqual(["Three", "Two", "One"]); // oldest first
    expect(list[0].lead_id).toBeNull();

    const team = await msgs(admin);
    expect(team).toHaveLength(1); // no separate "your leads" message for the admin
    expect(team[0].payload.count).toBe(4);
    expect(team[0].payload.leads.map((l) => l.name)).toContain("Admin's own");
  });

  it("can be switched off in Settings (Sales may)", async () => {
    await clear();
    await asUser(db, bdmA, (tx) => tx.query("select public.set_notification_pref('lead_untouched', false)"));
    await age(await createLead(db, bdmA, { name: "Muted" }), 4);
    await run(await at(13));
    expect(await msgs(bdmA)).toEqual([]);
    expect((await msgs(admin))[0].payload.leads.map((l) => l.name)).toEqual(["Muted"]);
  });

  it("forgets leads that left New, so coming back alerts again", async () => {
    const lead = (await one<{ id: string }>(db, "select id from public.leads where name = 'Muted'")).id;
    await db.query("update public.leads set stage_id = $2 where id = $1", [lead, open[1]]);
    await db.query("select private.cleanup_untouched_alerts()");
    const left = await rows(db, "select 1 from private.lead_untouched_alerts where lead_id = $1", [lead]);
    expect(left).toEqual([]);
  });
});
