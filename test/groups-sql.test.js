// supabase/groups.sql on a real Postgres (PGlite) over stand-ins for the live tables and their old
// "everyone can read" policies. Skipped unless PGlite can be loaded (see workout-sql.test.js).
// Fake runners and emails only (the repo is public).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

let pglitePath = null;
try { pglitePath = require.resolve("@electric-sql/pglite"); } catch { /* skipped below */ }
const skip = pglitePath ? false : "PGlite not installed (set NODE_PATH to a node_modules that has @electric-sql/pglite)";

const OPEN = t => `alter table ${t} enable row level security; create policy "authenticated can read ${t}" on ${t} for select to authenticated using (true);`;
const STUBS = `
  create role anon; create role authenticated; create role service_role;
  create schema auth;
  create function auth.jwt() returns jsonb language sql stable as $$ select jsonb_build_object('email', current_setting('test.email', true)) $$;
  grant usage on schema auth to authenticated;
  create table roles (email text primary key, role text not null);
  alter table roles enable row level security; create policy "authenticated can read roles" on roles for select to authenticated using (true);
  create table runner_emails ("ownerId" text, email text); alter table runner_emails enable row level security;
  create function my_runner_id() returns text language sql stable security definer set search_path = public as
    $$ select "ownerId" from runner_emails where lower(email) = lower(auth.jwt() ->> 'email') limit 1 $$;
  create table runners (id text primary key, name text, device text); ${OPEN("runners")}
  create table activities ("activityId" text primary key, "ownerId" text); ${OPEN("activities")}
  create table activity_details ("activityId" text primary key, laps jsonb); ${OPEN("activity_details")}
  create table daily_steps ("ownerId" text, steps int); ${OPEN("daily_steps")}
  create table plan_history ("ownerId" text, text text); ${OPEN("plan_history")}
  create table profiles ("ownerId" text, "photoUrl" text); ${OPEN("profiles")}
  create table records ("ownerId" text, "activityId" text); ${OPEN("records")}
  create table runner_fitness ("ownerId" text); ${OPEN("runner_fitness")}
  create table sleep ("ownerId" text); ${OPEN("sleep")}
  create table comments (id serial, "activityId" text, "authorName" text, text text); ${OPEN("comments")}
  create policy "authenticated can add comments" on comments for insert to authenticated with check (true);
  create table likes ("activityId" text, "authorName" text); ${OPEN("likes")}
  create policy "authenticated can add likes" on likes for insert to authenticated with check (true);
  create policy "authenticated can remove likes" on likes for delete to authenticated using (true);
  create table activity_photos (id serial, "activityId" text, url text); alter table activity_photos enable row level security;
  create policy "authenticated can read photo metadata" on activity_photos for select to authenticated using (true);
  create policy "authenticated can add photo metadata" on activity_photos for insert to authenticated with check (true);
  create table weekly_highlights (id serial primary key, "authorName" text, description text, status text default 'pending');
  alter table weekly_highlights enable row level security;
  create policy "authenticated can read approved highlights" on weekly_highlights for select to authenticated using (status = 'approved');
  create policy "authenticated can submit highlights" on weekly_highlights for insert to authenticated with check (true);
  create table weekly_highlight_photos (id serial, "highlightId" int, url text); alter table weekly_highlight_photos enable row level security;
  create policy "authenticated can read photos of visible highlights" on weekly_highlight_photos for select to authenticated
    using (exists (select 1 from weekly_highlights h where h.id = "highlightId"));
  create table races (id serial primary key, name text); ${OPEN("races")}
  create table race_rsvps ("raceId" int, "authorName" text); alter table race_rsvps enable row level security;
  create policy "authenticated can read race_rsvps" on race_rsvps for select to authenticated using (true);
  create policy "authenticated can add race_rsvps" on race_rsvps for insert to authenticated with check (true);

  insert into roles values ('coach@example.com', 'coach');
  insert into runners values ('i1', 'Ann', ''), ('i2', 'Ben', ''), ('i3', 'Cat', '');
  insert into runner_emails values ('i1', 'ann@example.com'), ('i2', 'ben@example.com'), ('i3', 'cat@example.com');
  insert into activities values ('a1', 'i1'), ('a2', 'i2'), ('a3', 'i3');
  insert into activity_details values ('a1', '[]'), ('a2', '[]'), ('a3', '[]');
  insert into plan_history values ('i1', 'Easy'), ('i3', 'Tempo');
  insert into sleep values ('i1'), ('i3');
  insert into comments ("activityId", "authorName", text) values ('a1', 'ben', 'nice'), ('a3', 'cat', 'hi');
  insert into likes values ('a1', 'ben'), ('a3', 'cat');
  insert into weekly_highlights ("authorName", description, status) values ('ann', 'old highlight', 'approved');
  insert into races (name) values ('City 10K');
  insert into race_rsvps values (1, 'ann'), (1, 'cat');
`;

async function fresh() {
  const { PGlite } = await import(pglitePath);
  const db = new PGlite();
  await db.exec(STUBS);
  const sql = fs.readFileSync(path.join(__dirname, "../supabase/groups.sql"), "utf8");
  await db.exec(sql);
  await db.exec(sql); // safe to run again
  await db.exec(`grant select, insert, update, delete on all tables in schema public to authenticated;
    grant usage on all sequences in schema public to authenticated;
    insert into groups (id, name) values ('g2', 'New trainees');
    update runners set group_id = 'g2' where id = 'i3';
    insert into weekly_highlights ("authorName", description, status, group_id) values ('cat', 'g2 highlight', 'approved', 'g2');
    insert into races (name, group_id) values ('G2 trial', 'g2');`);
  return db;
}
async function as(db, email, fn) {
  await db.exec(`set test.email = '${email}'; set role authenticated;`);
  try { return await fn(); } finally { await db.exec(`reset role; set test.email = '';`); }
}
const col = async (db, q, c) => (await db.query(q)).rows.map(r => r[c]).sort();

test("existing runners are in 'main'; a runner reads only their own group", { skip }, async () => {
  const db = await fresh();
  assert.deepEqual(await col(db, `select id from runners where group_id = 'main'`, "id"), ["i1", "i2"]);
  await as(db, "ann@example.com", async () => {
    assert.deepEqual(await col(db, "select id from runners", "id"), ["i1", "i2"]);
    assert.deepEqual(await col(db, `select "activityId" from activities`, "activityId"), ["a1", "a2"]);
    assert.deepEqual(await col(db, `select "activityId" from activity_details`, "activityId"), ["a1", "a2"]);
    assert.deepEqual(await col(db, `select text from plan_history`, "text"), ["Easy"]);
    assert.equal((await db.query("select * from sleep")).rows.length, 1);
    assert.deepEqual(await col(db, "select text from comments", "text"), ["nice"]);
    assert.deepEqual(await col(db, `select "activityId" from likes`, "activityId"), ["a1"]);
    assert.deepEqual(await col(db, "select description from weekly_highlights", "description"), ["old highlight"]);
    assert.deepEqual(await col(db, "select name from races", "name"), ["City 10K"]);
    assert.deepEqual(await col(db, `select "authorName" from race_rsvps`, "authorName"), ["ann"]);
    assert.deepEqual(await col(db, "select id from groups", "id"), ["main"]);
    assert.deepEqual(await col(db, "select author from author_runners()", "author"), ["ann", "ben"]);
  });
  await as(db, "cat@example.com", async () => {
    assert.deepEqual(await col(db, "select id from runners", "id"), ["i3"]);
    assert.deepEqual(await col(db, `select text from plan_history`, "text"), ["Tempo"]);
    assert.deepEqual(await col(db, "select name from races", "name"), ["City 10K", "G2 trial"]);
    assert.deepEqual(await col(db, "select description from weekly_highlights", "description"), ["g2 highlight"]);
  });
});

test("a runner can't like, comment on or add a photo to another group's run", { skip }, async () => {
  const db = await fresh();
  await as(db, "cat@example.com", async () => {
    await db.query(`insert into likes values ('a3', 'cat')`);
    for (const q of [`insert into likes values ('a1', 'cat')`,
      `insert into comments ("activityId", "authorName", text) values ('a1', 'cat', 'x')`,
      `insert into activity_photos ("activityId", url) values ('a1', 'u')`])
      await assert.rejects(db.query(q), /row-level security/);
    await db.query(`delete from likes where "activityId" = 'a1'`); // not visible: deletes nothing
  });
  assert.equal((await db.query(`select * from likes where "activityId" = 'a1'`)).rows.length, 1);
});

test("a new highlight is filed under the writer's group", { skip }, async () => {
  const db = await fresh();
  await as(db, "cat@example.com", () => db.query(`insert into weekly_highlights ("authorName", description) values ('cat', 'mine')`));
  assert.equal((await db.query(`select group_id from weekly_highlights where description = 'mine'`)).rows[0].group_id, "g2");
  await as(db, "cat@example.com", async () => {
    await assert.rejects(db.query(`insert into weekly_highlights ("authorName", description, group_id) values ('cat', 'x', 'main')`), /row-level security/);
  });
});

test("the coach reads every group", { skip }, async () => {
  const db = await fresh();
  await as(db, "coach@example.com", async () => {
    assert.deepEqual(await col(db, "select id from runners", "id"), ["i1", "i2", "i3"]);
    assert.deepEqual(await col(db, "select id from groups", "id"), ["g2", "main"]);
    assert.equal((await db.query("select * from comments")).rows.length, 2);
    assert.equal((await db.query("select * from race_rsvps")).rows.length, 2);
  });
});

test("a login with no runner link sees no runner data", { skip }, async () => {
  const db = await fresh();
  await as(db, "stranger@example.com", async () => {
    assert.equal((await db.query("select * from runners")).rows.length, 0);
    assert.equal((await db.query("select * from activities")).rows.length, 0);
  });
});
