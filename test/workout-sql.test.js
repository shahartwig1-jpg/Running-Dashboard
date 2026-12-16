// supabase/workout_builder.sql on a real Postgres (PGlite, in-process), with small stand-ins for
// Supabase's auth schema and roles. PGlite isn't a dependency of this repo: the test is skipped
// unless it can be loaded, e.g.  NODE_PATH=/path/to/node_modules node --test
// It checks SQL behaviour, not concurrency: PGlite is one connection, so row locks and the
// advisory lock are exercised but not contended here.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const PD = require("../plan-dates");

let pglitePath = null;
try { pglitePath = require.resolve("@electric-sql/pglite"); } catch { /* skipped below */ }
const skip = pglitePath ? false : "PGlite not installed (set NODE_PATH to a node_modules that has @electric-sql/pglite)";

const COACH = "00000000-0000-0000-0000-00000000c0ac";
const OTHER = "00000000-0000-0000-0000-0000000000b2";
const D1 = "11111111-1111-1111-1111-111111111111";
const ATH = "i100";

const STUBS = `
  create role anon; create role authenticated; create role service_role;
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select jsonb_build_object('email', current_setting('test.email', true)) $$;
  grant usage on schema auth to authenticated, anon, service_role;
  create table roles (email text primary key, role text not null);
  create table plan_history ("ownerId" text not null, "weekStart" date not null, weekday integer not null, text text, "fetchedAt" timestamptz not null, primary key ("ownerId", "weekStart", weekday));
  alter table plan_history enable row level security;
  create policy r on plan_history for select to authenticated using (true);
  create policy i on plan_history for insert to authenticated with check (exists (select 1 from roles where email = (auth.jwt() ->> 'email') and role = 'coach'));
  create policy u on plan_history for update to authenticated using (exists (select 1 from roles where email = (auth.jwt() ->> 'email') and role = 'coach'));
  alter table roles enable row level security;
  create policy rr on roles for select to authenticated using (true);
  insert into auth.users values ('${COACH}'), ('${OTHER}');
  insert into roles values ('coach@example.com', 'coach');
`;
const GRANTS = `
  grant select, insert, update, delete on workout_drafts to authenticated;
  grant select on workout_publications to authenticated;
  grant select, insert, update on plan_history to authenticated;
  grant select on roles to authenticated;
  grant all on all tables in schema public to service_role;
`;

const items = (...uids) => JSON.stringify(uids.map(uid => ({ uid, date: "2026-12-17", title: "Easy", steps: [] })));

async function fresh() {
  const { PGlite } = await import(pglitePath);
  const db = new PGlite();
  await db.exec(STUBS);
  await db.exec(fs.readFileSync(path.join(__dirname, "../supabase/workout_builder.sql"), "utf8"));
  await db.exec(GRANTS);
  return db;
}
// Run as a logged-in user (RLS on), then back to the superuser.
async function as(db, uid, email, fn) {
  await db.exec(`set test.uid = '${uid}'; set test.email = '${email}'; set role authenticated;`);
  try { return await fn(); } finally { await db.exec(`reset role; set test.uid = ''; set test.email = '';`); }
}
const rejects = (p, re) => assert.rejects(p, e => re.test(e.message));

test("drafts: version is the server's, payload is bounded, uids are distinct", { skip }, async () => {
  const db = await fresh();
  await as(db, COACH, "coach@example.com", async () => {
    await db.query(`insert into workout_drafts (id, athlete_id, version, items) values ($1, $2, 99, $3)`, [D1, ATH, items("wb_aaaaaaaa01")]);
    assert.strictEqual((await db.query(`select version from workout_drafts`)).rows[0].version, 1, "client version ignored");
    // compare-and-set save, the way the page saves (PATCH ...&version=eq.<loaded>)
    const a = await db.query(`update workout_drafts set items = $1 where id = $2 and version = 1 returning version`, [items("wb_aaaaaaaa01", "wb_aaaaaaaa02"), D1]);
    assert.strictEqual(a.rows[0].version, 2);
    const b = await db.query(`update workout_drafts set items = $1 where id = $2 and version = 1 returning version`, [items("wb_aaaaaaaa03"), D1]);
    assert.strictEqual(b.rows.length, 0, "a second tab that loaded version 1 can't overwrite version 2");
    await rejects(db.query(`update workout_drafts set items = $1 where id = $2`, [items("wb_aaaaaaaa01", "wb_aaaaaaaa01"), D1]), /duplicate workout uid/);
    await rejects(db.query(`update workout_drafts set items = $1 where id = $2`, [JSON.stringify([{ uid: "x" }]), D1]), /valid uid/);
    const many = items(...Array.from({ length: 15 }, (_, i) => "wb_aaaaaaaa" + String(i).padStart(2, "0")));
    await rejects(db.query(`update workout_drafts set items = $1 where id = $2`, [many, D1]), /1 to 14/);
    await db.query(`update workout_drafts set athlete_id = 'i999', items = $1 where id = $2`, [items("wb_aaaaaaaa04"), D1]);
    assert.strictEqual((await db.query(`select athlete_id from workout_drafts`)).rows[0].athlete_id, ATH, "runner can't change");
  });
});

test("RLS: only the owning, active coach sees drafts and publications; nobody writes publications from the page", { skip }, async () => {
  const db = await fresh();
  await db.query(`insert into workout_drafts (id, owner_user_id, athlete_id, items) values ($1, $2, $3, $4)`, [D1, COACH, ATH, items("wb_aaaaaaaa01")]);
  await db.query(`insert into workout_publications (draft_id, draft_version, item_uid, athlete_id, day, credential_route, payload) values ($1, 1, 'wb_aaaaaaaa01', $2, '2026-12-17', 'coach', '{}')`, [D1, ATH]);
  await as(db, COACH, "coach@example.com", async () => {
    assert.strictEqual((await db.query(`select * from workout_drafts`)).rows.length, 1);
    assert.strictEqual((await db.query(`select * from workout_publications`)).rows.length, 1);
    await rejects(db.query(`update workout_publications set status = 'accepted'`), /permission denied/);
    await rejects(db.query(`insert into workout_publications (draft_id, draft_version, item_uid, athlete_id, day, credential_route, payload) values ('${D1}', 1, 'wb_bbbbbbbb01', '${ATH}', '2026-12-17', 'coach', '{}')`), /permission denied/);
  });
  // same user id but no longer a coach (removed from roles): sees nothing
  await as(db, COACH, "former@example.com", async () => {
    assert.strictEqual((await db.query(`select * from workout_drafts`)).rows.length, 0);
    assert.strictEqual((await db.query(`select * from workout_publications`)).rows.length, 0);
    await rejects(db.query(`insert into workout_drafts (athlete_id, items) values ($1, $2)`, [ATH, items("wb_cccccccc01")]), /row-level security/);
  });
  await as(db, OTHER, "coach@example.com", async () => {
    assert.strictEqual((await db.query(`select * from workout_drafts`)).rows.length, 0, "another user's drafts are invisible");
  });
  await as(db, COACH, "coach@example.com", async () => {
    await rejects(db.query(`select wb_merge_plan_line('wb_aaaaaaaa01', 'x')`), /permission denied/);
  });
});

test("publications: claims are compare-and-set, and accepted / payload / event id can't go back", { skip }, async () => {
  const db = await fresh();
  await db.query(`insert into workout_drafts (id, owner_user_id, athlete_id, items) values ($1, $2, $3, $4)`, [D1, COACH, ATH, items("wb_aaaaaaaa01")]);
  await db.query(`insert into workout_publications (draft_id, draft_version, item_uid, athlete_id, day, credential_route, payload, status) values ($1, 1, 'wb_aaaaaaaa01', $2, '2026-12-17', 'coach', '{"v":1}', 'uncertain')`, [D1, ATH]);
  // the same statement shape the Edge Function sends through PostgREST
  const claim = tok => db.query(`update workout_publications set claim_token = $1, claimed_until = now() + interval '120 seconds'
    where item_uid = 'wb_aaaaaaaa01' and status in ('pending','uncertain','failed','skipped_conflict')
      and (claimed_until is null or claimed_until < now()) returning claim_token`, [tok]);
  assert.strictEqual((await claim("aaaaaaaa-0000-0000-0000-000000000001")).rows.length, 1);
  assert.strictEqual((await claim("aaaaaaaa-0000-0000-0000-000000000002")).rows.length, 0, "a second caller can't claim a live claim");
  await db.query(`update workout_publications set claimed_until = now() - interval '1 second'`); // the first caller crashed
  assert.strictEqual((await claim("aaaaaaaa-0000-0000-0000-000000000003")).rows.length, 1, "an expired claim can be taken over");
  const late = await db.query(`update workout_publications set status = 'failed' where item_uid = 'wb_aaaaaaaa01' and claim_token = 'aaaaaaaa-0000-0000-0000-000000000001' returning id`);
  assert.strictEqual(late.rows.length, 0, "the crashed caller's late write is ignored");
  await rejects(db.query(`update workout_publications set payload = '{"v":2}'`), /frozen/);
  await db.query(`update workout_publications set status = 'accepted', intervals_event_id = '77', claim_token = null, claimed_until = null`);
  await rejects(db.query(`update workout_publications set status = 'uncertain'`), /stays accepted/);
  await rejects(db.query(`update workout_publications set intervals_event_id = '78'`), /set once/);
  assert.strictEqual((await claim("aaaaaaaa-0000-0000-0000-000000000004")).rows.length, 0, "an accepted row can't be claimed for sending");
});

test("wb_merge_plan_line: atomic, once per publication, into the right week and day, keeping existing text", { skip }, async () => {
  const db = await fresh();
  await db.query(`insert into workout_drafts (id, owner_user_id, athlete_id, items) values ($1, $2, $3, $4)`, [D1, COACH, ATH, items("wb_aaaaaaaa01", "wb_aaaaaaaa02")]);
  const pub = (uid, day, status = "accepted") => db.query(`insert into workout_publications (draft_id, draft_version, item_uid, athlete_id, day, credential_route, payload, status) values ($1, 1, $2, $3, $4, 'coach', '{}', $5)`, [D1, uid, ATH, day, status]);
  await pub("wb_aaaaaaaa01", "2026-12-17");
  await pub("wb_aaaaaaaa02", "2026-12-17");
  await db.query(`insert into plan_history values ($1, '2026-12-12', 4, 'Strength 20''', now())`, [ATH]);
  const merge = (uid, line) => db.query(`select wb_merge_plan_line($1, $2) t`, [uid, line]).then(r => r.rows[0].t);
  assert.strictEqual(await merge("wb_aaaaaaaa01", "Tempo"), "Strength 20' + Tempo");
  assert.strictEqual(await merge("wb_aaaaaaaa01", "Tempo"), "Strength 20' + Tempo", "a retry adds nothing");
  assert.strictEqual(await merge("wb_aaaaaaaa02", "Hills"), "Strength 20' + Tempo + Hills", "a second same-day workout is kept too");
  assert.deepStrictEqual((await db.query(`select plan_saved, plan_text from workout_publications order by item_uid`)).rows,
    [{ plan_saved: true, plan_text: "Tempo" }, { plan_saved: true, plan_text: "Hills" }]);
  await pub("wb_aaaaaaaa03", "2026-12-18", "uncertain");
  await rejects(merge("wb_aaaaaaaa03", "X"), /only an accepted/);
  // the week key matches plan-dates.js for every weekday, across a month and a year boundary
  const days = ["2026-12-13", "2026-12-19", "2026-12-20", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"];
  for (const [i, day] of days.entries()) {
    const uid = "wb_dddddddd" + String(i).padStart(2, "0");
    await pub(uid, day);
    await merge(uid, "Run " + day);
    const want = { weekStart: PD.planWeekKey(PD.sundayOf(day)), weekday: PD.weekdayOf(day) };
    const got = (await db.query(`select to_char("weekStart", 'YYYY-MM-DD') "weekStart", weekday from plan_history where text = $1`, ["Run " + day])).rows[0];
    assert.deepStrictEqual(got, want, day);
  }
});

test("wb_save_plan_days: the Plans editor can't overwrite a line added meanwhile", { skip }, async () => {
  const db = await fresh();
  await db.query(`insert into plan_history values ($1, '2026-12-12', 4, 'Strength 20'' + Tempo', now())`, [ATH]);
  const save = days => db.query(`select wb_save_plan_days($1, '2026-12-12', $2) r`, [ATH, JSON.stringify(days)]).then(r => r.rows[0].r);
  await as(db, COACH, "coach@example.com", async () => {
    // the editor loaded "Strength 20'" before the workout was added: refused, nothing written
    const stale = await save([{ weekday: 4, expected: "Strength 20'", text: "Strength 30'" }, { weekday: 5, expected: "", text: "Easy" }]);
    assert.strictEqual(stale.ok, false);
    assert.deepStrictEqual(stale.conflicts, [4]);
    assert.strictEqual(stale.days[4], "Strength 20' + Tempo");
    assert.strictEqual(stale.days[5], "", "all or nothing");
    const okay = await save([{ weekday: 4, expected: "Strength 20' + Tempo", text: "Strength 30' + Tempo" }, { weekday: 5, expected: "", text: "Easy" }]);
    assert.strictEqual(okay.ok, true);
    assert.deepStrictEqual(okay.days, ["", "", "", "", "Strength 30' + Tempo", "Easy", ""]);
  });
  await as(db, OTHER, "runner@example.com", async () => {
    await rejects(save([{ weekday: 1, expected: "", text: "x" }]), /only a coach/);
  });
});

test("wb_merge_text matches publish-core's mergePlanText", { skip }, async () => {
  const db = await fresh();
  const { mergePlanText } = await import(path.join(__dirname, "../supabase/functions/workout-publish/publish-core.mjs"));
  for (const [a, b] of [[null, "A"], ["", "A"], ["Rest", "A"], ["מנוחה", "A"], ["A", "A"], ["B", "A"], ["  B ", "A"], ["X + A", "A"]]) {
    const sql = (await db.query(`select wb_merge_text($1, $2) t`, [a, b])).rows[0].t;
    assert.strictEqual(sql, mergePlanText(a, b), JSON.stringify([a, b]));
  }
});
