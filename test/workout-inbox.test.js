// Workout Inbox feasibility test: supabase/workout_inbox.sql on a real Postgres (PGlite, in-process)
// with stand-ins for Supabase's auth and roles, plus inbox-core.js. Fake athletes only.
// Skipped unless PGlite loads, e.g.  NODE_PATH=/path/to/node_modules node --test
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const WS = require("../workout-schema");
const core = require("../inbox-core");

let pglitePath = null;
try { pglitePath = require.resolve("@electric-sql/pglite"); } catch { /* skipped below */ }
const skip = pglitePath ? false : "PGlite not installed (set NODE_PATH to a node_modules that has @electric-sql/pglite)";

const FIX = path.join(__dirname, "fixtures/inbox");
const OUT = JSON.parse(fs.readFileSync(path.join(FIX, "processor-output.json"), "utf8"));
const A = { email: "dana@example.com", id: "i901" };   // fake athlete
const B = { email: "lior@example.com", id: "i902" };   // fake athlete
const C = { email: "coach@example.com" };              // fake coach

const STUBS = `
  create role anon; create role authenticated; create role service_role;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select jsonb_build_object('email', current_setting('test.email', true)) $$;
  grant usage on schema auth to authenticated, anon, service_role;
  create table roles (email text primary key, role text not null);
  insert into roles values ('${C.email}', 'coach');
  create table runner_emails ("ownerId" text primary key, email text not null);
  insert into runner_emails values ('${A.id}', '${A.email}'), ('${B.id}', '${B.email}');
  create function my_runner_id() returns text language plpgsql security definer stable set search_path = public as $$
    declare r text; begin select "ownerId" into r from runner_emails where lower(email) = lower(auth.jwt() ->> 'email') limit 1; return r; end $$;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (bucket_id text, name text);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  grant usage on schema storage to authenticated;
  grant insert on storage.objects to authenticated;
  create function wb_is_coach() returns boolean language sql stable security definer set search_path = public as $$
    select exists (select 1 from roles where email = (auth.jwt() ->> 'email') and role = 'coach') $$;
`;

async function fresh() {
  const { PGlite } = await import(pglitePath);
  const db = new PGlite();
  await db.exec(STUBS);
  await db.exec(fs.readFileSync(path.join(__dirname, "../supabase/workout_inbox.sql"), "utf8"));
  return db;
}
async function as(db, who, fn) {
  await db.exec(`set test.email = '${who.email || ""}'; set role ${who.role || "authenticated"};`);
  try { return await fn(); } finally { await db.exec(`reset role; set test.email = '';`); }
}
const SERVICE = { role: "service_role" };
const ANON = { role: "anon" };
const rejects = (p, re) => assert.rejects(p, e => re.test(e.message));
const sendText = (db, who, date, body) => as(db, who, () =>
  db.query(`insert into workout_inbox (requested_date, kind, body_text) values ($1, 'text', $2) returning *`, [date, body]));

test("athletes: rows are theirs, private, bounded; photos only in their own folder", { skip }, async () => {
  const db = await fresh();
  const r = await as(db, A, () => db.query(`insert into workout_inbox (athlete_id, requested_date, kind, body_text, status, draft_item)
    values ('${B.id}', '2026-12-26', 'text', 'x', 'ready', '{}') returning *`));
  assert.strictEqual(r.rows[0].athlete_id, A.id, "athlete id comes from the login, not the client");
  assert.strictEqual(r.rows[0].status, "pending");
  assert.strictEqual(r.rows[0].draft_item, null, "a client can't plant a draft");
  await sendText(db, B, "2026-12-27", "y");
  assert.strictEqual((await as(db, A, () => db.query(`select * from workout_inbox`))).rows.length, 1, "A sees only A's");
  assert.strictEqual((await as(db, C, () => db.query(`select * from workout_inbox`))).rows.length, 2, "coach sees all");
  await rejects(as(db, ANON, () => db.query(`select * from workout_inbox`)), /permission denied/);
  await rejects(as(db, { email: "stranger@example.com" }, () => db.query(`insert into workout_inbox (requested_date, kind, body_text) values ('2026-12-26', 'text', 'x')`)), /not linked/);
  await rejects(as(db, A, () => db.query(`insert into workout_inbox (requested_date, kind, object_path) values ('2026-12-26', 'photo', '${B.id}/a.jpg')`)), /own folder/);
  await as(db, A, () => db.query(`insert into workout_inbox (requested_date, kind, object_path) values ('2026-12-26', 'photo', '${A.id}/a.jpg')`));
  await as(db, A, () => db.query(`insert into workout_inbox (requested_date, kind, object_path) values ('2026-12-26', 'pdf', '${A.id}/plan.pdf')`));
  await rejects(as(db, A, () => db.query(`insert into workout_inbox (requested_date, kind, object_path) values ('2026-12-26', 'pdf', '${A.id}/../${B.id}/x.pdf')`)), /check constraint/);
  await rejects(as(db, A, () => db.query(`insert into workout_inbox (requested_date, kind) values ('2026-12-26', 'pdf')`)), /check constraint/);
  // storage: uploads only into the athlete's own folder of the private bucket
  await as(db, A, () => db.query(`insert into storage.objects (bucket_id, name) values ('workout-inbox', '${A.id}/plan.pdf')`));
  await rejects(as(db, A, () => db.query(`insert into storage.objects (bucket_id, name) values ('workout-inbox', '${B.id}/plan.pdf')`)), /row-level security/);
  assert.deepStrictEqual((await db.query(`select public, allowed_mime_types from storage.buckets where id = 'workout-inbox'`)).rows[0],
    { public: false, allowed_mime_types: ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"] });
  for (let i = 0; i < 2; i++) await sendText(db, A, "2026-12-28", "z");
  await rejects(sendText(db, A, "2026-12-28", "z"), /too many/);
  await rejects(as(db, A, () => db.query(`update workout_inbox set status = 'declined'`)).then(x => { if (!x.affectedRows) throw new Error("no rows: blocked"); }), /no rows|permission denied/);
  await rejects(as(db, A, () => db.query(`select * from inbox_claim(15)`)), /permission denied/);
  await rejects(as(db, C, () => db.query(`select * from inbox_claim(15)`)), /permission denied/);
});

test("processor: one claim per row, invalid drafts are refused, retries are safe, stale claims lose", { skip }, async () => {
  const db = await fresh();
  await sendText(db, A, "2026-12-26", fs.readFileSync(path.join(FIX, "text-request.txt"), "utf8"));
  const svc = fn => as(db, SERVICE, fn);
  const row = await svc(() => core.claim(db));
  assert.strictEqual(row.status, "processing");
  assert.strictEqual(await svc(() => core.claim(db)), null, "a second worker gets nothing");

  // guessing a pace for the 2 min between reps (no question, no "by feel" quote) is refused
  const guess = { item: OUT.text.item, questions: [] };
  const bad = await svc(() => core.submit(db, row, guess));
  assert.strictEqual(bad.ok, false);
  assert.match(bad.errors.join(" "), /step 1\.1 \(recovery\) has no pace/);
  // a wrong date or an invalid step is refused too
  const wrongDate = await svc(() => core.submit(db, row, { ...OUT.text, item: { ...OUT.text.item, date: "2026-12-27" } }));
  assert.match(wrongDate.errors.join(" "), /not the requested date/);
  const badStep = JSON.parse(JSON.stringify(OUT.text)); badStep.item.steps[0].role = "jog";
  assert.match((await svc(() => core.submit(db, row, badStep))).errors.join(" "), /unknown step type/);
  assert.strictEqual((await db.query(`select status from workout_inbox`)).rows[0].status, "processing", "nothing stored");

  const ok = await svc(() => core.submit(db, row, OUT.text));
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.row.status, "needs_answer");
  assert.strictEqual(ok.row.questions[0].step, "1.1");
  const again = await svc(() => core.submit(db, row, OUT.text));
  assert.strictEqual(again.row.id, ok.row.id, "a retried submit returns the stored row");
  await rejects(svc(() => core.submit(db, { ...row, claim_token: "00000000-0000-0000-0000-000000000000" }, OUT.text)), /claim lost/);

  // lease: a crashed worker's claim is taken over, and its late write is ignored
  await sendText(db, B, "2026-12-29", "photo stand-in");
  const first = await svc(() => core.claim(db));
  await db.query(`update workout_inbox set claimed_at = now() - interval '20 minutes' where id = $1`, [first.id]);
  const second = await svc(() => core.claim(db));
  assert.strictEqual(second.id, first.id);
  assert.notStrictEqual(second.claim_token, first.claim_token);
  await rejects(svc(() => core.submit(db, first, OUT.photo)), /claim lost/);
  await svc(() => core.release(db, second));
  assert.strictEqual((await db.query(`select status from workout_inbox where id = $1`, [first.id])).rows[0].status, "pending");
});

test("end to end: synthetic text and photo -> drafts with Garmin step types and pace -> Open in builder", { skip }, async () => {
  const db = await fresh();
  await sendText(db, A, "2026-12-26", fs.readFileSync(path.join(FIX, "text-request.txt"), "utf8"));
  await as(db, B, () => db.query(`insert into workout_inbox (requested_date, kind, object_path) values ('2026-12-29', 'photo', '${B.id}/photo-request.jpg')`));
  const svc = fn => as(db, SERVICE, fn);
  const results = { text: OUT.text, photo: OUT.photo };
  for (let row; (row = await svc(() => core.claim(db)));) {
    const r = await svc(() => core.submit(db, row, results[row.kind]));
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  }
  const rows = Object.fromEntries((await db.query(`select * from workout_inbox`)).rows.map(r => [r.kind, r]));
  assert.strictEqual(rows.text.status, "needs_answer", "the unclear 2 min goes to the coach as a question");
  assert.strictEqual(rows.photo.status, "ready");

  // the coach can't edit the stored draft, only move the request on
  await rejects(as(db, C, () => db.query(`update workout_inbox set draft_item = '{}' where id = $1`, [rows.photo.id])), /permission denied/);
  await rejects(as(db, C, () => db.query(`update workout_inbox set status = 'ready' where id = $1`, [rows.text.id])), /not allowed/);
  const item = core.toBuilderItem(rows.photo);
  await as(db, C, () => db.query(`update workout_inbox set status = 'in_builder' where id = $1`, [rows.photo.id]));
  assert.strictEqual((await db.query(`select status from workout_inbox where id = $1`, [rows.photo.id])).rows[0].status, "in_builder");
  assert.throws(() => core.toBuilderItem(rows.text), /not ready/);

  // what the builder would send: every step has its Garmin type and the pace from the card
  assert.notStrictEqual(item.uid, OUT.photo.item.uid, "the builder gets a fresh uid");
  const text = WS.toIntervalsText(item);
  assert.match(text, /Warmup\n- 2km 5:40-6:00\/km Pace intensity=warmup/);
  assert.match(text, /6x\n- 0\.8km 3:55-4:00\/km Pace intensity=active\n- 0\.4km 6:00-6:30\/km Pace intensity=recovery/);
  assert.match(text, /Cooldown\n- 2km 5:40-6:00\/km Pace intensity=cooldown/);
  fs.mkdirSync(path.join(FIX, "out"), { recursive: true });
  fs.writeFileSync(path.join(FIX, "out/photo-intervals.txt"), text);
});
