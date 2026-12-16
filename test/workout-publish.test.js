// The workout-publish Edge Function's logic, against fake Supabase and Intervals.icu (no network).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const WS = require("../workout-schema");
const PD = require("../plan-dates");

const FN = path.join(__dirname, "../supabase/functions/workout-publish");
const core = () => import(path.join(FN, "publish-core.mjs"));

test("the function's copies of the shared modules match the repo's", () => {
  for (const f of ["workout-schema.js", "plan-dates.js"])
    assert.strictEqual(fs.readFileSync(path.join(FN, f), "utf8"), fs.readFileSync(path.join(__dirname, "..", f), "utf8"), f);
});

const COACH = { id: "u-coach", email: "coach@example.com" };
const ATH = "i100";

function item(uid, date, title = "Easy") {
  return { uid, date, title, steps: [{ kind: "step", role: "steady", length: { type: "distance", meters: 10000 }, target: { type: "pace", min: 300, max: 345 } }] };
}

// A small in-memory world: drafts, publications (unique item_uid), plan_history, and an Intervals calendar.
function world({ items, routes = { [ATH]: "coach" }, calendar = [], plan = {}, coaches = [COACH.email] } = {}) {
  const draft = { id: "11111111-1111-1111-1111-111111111111", owner_user_id: COACH.id, athlete_id: ATH, version: 3, items };
  const pubs = new Map();
  let nextId = 1, nextEvent = 500;
  const log = { creates: [], lists: 0 };
  const w = {
    draft, pubs, plan, calendar, log,
    createBehaviour: () => "ok", // "ok" | "timeout" | "http400" | "timeout-but-created"
    planFails: false,
  };
  const db = {
    getDraft: async id => (id === draft.id ? JSON.parse(JSON.stringify(draft)) : null),
    getPublication: async uid => (pubs.has(uid) ? { ...pubs.get(uid) } : null),
    insertPublication: async row => {
      if (pubs.has(row.item_uid)) return null;
      const p = { id: "p" + nextId++, ...row, intervals_event_id: null, error: null };
      pubs.set(row.item_uid, p);
      return { ...p };
    },
    updatePublication: async (id, patch) => {
      const p = [...pubs.values()].find(x => x.id === id);
      Object.assign(p, patch);
      return { ...p };
    },
    countRecentAttempts: async () => [...pubs.values()].reduce((n, p) => n + (p.attempts || 0), 0),
    getPlanText: async (o, ws, wd) => plan[`${o}|${ws}|${wd}`] ?? null,
    upsertPlanRow: async r => { if (w.planFails) throw new Error("db down"); plan[`${r.ownerId}|${r.weekStart}|${r.weekday}`] = r.text; },
  };
  const intervals = {
    listEvents: async (route, a, day) => { log.lists++; return calendar.filter(e => e.athlete === a && e.start_date_local.startsWith(day)); },
    createEvent: async (route, a, ev) => {
      log.creates.push({ route, a, ev });
      const how = w.createBehaviour(ev);
      const upsert = () => {
        const existing = calendar.find(e => e.athlete === a && e.uid === ev.uid);
        if (existing) { Object.assign(existing, ev); return existing; }
        const e = { id: nextEvent++, athlete: a, ...ev };
        calendar.push(e);
        return e;
      };
      if (how === "http400") return { ok: false, definite: true, error: "Intervals.icu answered HTTP 400" };
      if (how === "timeout") return { ok: false, definite: false, error: "no answer from Intervals.icu" };
      if (how === "timeout-but-created") { upsert(); return { ok: false, definite: false, error: "no answer from Intervals.icu" }; }
      return { ok: true, event: upsert() };
    },
    getAthlete: async () => ({ icu_garmin_upload_workouts: true, icu_garmin_training: false }),
  };
  w.deps = { db, intervals, isCoach: async e => coaches.includes(e), routeFor: a => routes[a] || null, WS, PD, now: () => new Date("2026-12-16T10:00:00Z") };
  return w;
}

const req = (w, uids, extra = {}) => ({ draftId: w.draft.id, version: w.draft.version, itemUids: uids, ...extra });

test("publishes, writes the plan for that runner only, and reports Garmin as a warning", async () => {
  const { publish } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Easy 10k")] });
  const out = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.results[0].status, "accepted");
  assert.strictEqual(out.body.results[0].planSaved, true);
  assert.deepStrictEqual(out.body.garmin, { uploadWorkouts: true, training: false });
  const sent = w.log.creates[0].ev;
  assert.strictEqual(sent.uid, "wb_aaaaaaaa01");
  assert.strictEqual(sent.start_date_local, "2026-12-17T00:00:00");
  assert.strictEqual(sent.description, "Main set\n- 10km 5:00-5:45/km Pace\n");
  assert.deepStrictEqual(Object.keys(w.plan), [`${ATH}|2026-12-12|4`]); // Thursday of the week keyed by Sat 12 Dec
  assert.strictEqual(w.plan[`${ATH}|2026-12-12|4`], "Easy 10k: 10 km @5:00-5:45");
});

test("a second tap or retry does not send again", async () => {
  const { publish } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  const again = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(again.body.results[0].status, "accepted");
  assert.strictEqual(w.log.creates.length, 1);
  assert.strictEqual(w.calendar.length, 1);
});

test("an unknown outcome is shown as uncertain, then reconciled by reading the day back, not resent", async () => {
  const { publish } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout-but-created";
  const first = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(first.body.results[0].status, "uncertain");
  assert.strictEqual(first.body.results[0].planSaved, false);
  w.createBehaviour = () => "ok";
  const second = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(second.body.results[0].status, "accepted");
  assert.strictEqual(w.log.creates.length, 1, "found by its uid, so no second create");
  assert.strictEqual(w.calendar.length, 1);
  assert.strictEqual(second.body.results[0].planSaved, true);
});

test("an unknown outcome that really failed is sent again with the same uid (no duplicate possible)", async () => {
  const { publish } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout";
  await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  w.createBehaviour = () => "ok";
  const out = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(out.body.results[0].status, "accepted");
  assert.deepStrictEqual(w.log.creates.map(c => c.ev.uid), ["wb_aaaaaaaa01", "wb_aaaaaaaa01"]);
  assert.strictEqual(w.calendar.length, 1);
});

test("a definite refusal is failed, not uncertain", async () => {
  const { publish } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "http400";
  const out = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(out.body.results[0].status, "failed");
  assert.match(out.body.results[0].error, /HTTP 400/);
  assert.deepStrictEqual(w.plan, {});
});

test("a day with another workout: nothing is sent until the coach picks add or skip", async () => {
  const { publish } = await core();
  const cal = [{ id: 9, athlete: ATH, uid: "someone-else", category: "WORKOUT", name: "Long run", start_date_local: "2026-12-18T00:00:00" }];
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17"), item("wb_aaaaaaaa02", "2026-12-18")], calendar: cal });
  const asked = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01", "wb_aaaaaaaa02"]), deps: w.deps });
  assert.strictEqual(asked.status, 409);
  assert.deepStrictEqual(asked.body.conflicts, [{ uid: "wb_aaaaaaaa02", date: "2026-12-18", existing: ["Long run"] }]);
  assert.strictEqual(w.log.creates.length, 0);
  assert.strictEqual(w.pubs.size, 0);

  const skipped = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01", "wb_aaaaaaaa02"], { collision: "skip" }), deps: w.deps });
  assert.deepStrictEqual(skipped.body.results.map(r => r.status), ["accepted", "skipped_conflict"]);
  assert.strictEqual(w.log.creates.length, 1);

  const added = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa02"], { collision: "add" }), deps: w.deps });
  assert.strictEqual(added.body.results[0].status, "accepted");
  assert.strictEqual(w.calendar.filter(e => e.start_date_local.startsWith("2026-12-18")).length, 2); // added, the other one untouched
});

test("the plan keeps what the coach already wrote for that day", async () => {
  const { publish } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Tempo")], plan: { [`${ATH}|2026-12-12|4`]: "Strength 20'" } });
  await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(w.plan[`${ATH}|2026-12-12|4`], "Strength 20' + Tempo: 10 km @5:00-5:45");
});

test("a failed plan save is repaired on the next call without sending the workout again", async () => {
  const { publish } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.planFails = true;
  const first = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(first.body.results[0].status, "accepted");
  assert.strictEqual(first.body.results[0].planSaved, false);
  assert.match(first.body.results[0].planError, /not updated/);
  w.planFails = false;
  const second = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(second.body.results[0].planSaved, true);
  assert.strictEqual(w.log.creates.length, 1);
});

test("refuses: not logged in, not a coach, someone else's draft, stale version, unlisted runner, invalid item", async () => {
  const { publish } = await core();
  const mk = () => world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  let w = mk();
  assert.strictEqual((await publish({ user: null, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps })).status, 401);
  assert.strictEqual((await publish({ user: { id: "u2", email: "runner@example.com" }, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps })).status, 403);
  w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")], coaches: [COACH.email, "other@example.com"] });
  assert.strictEqual((await publish({ user: { id: "u-other", email: "other@example.com" }, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps })).status, 404);
  w = mk();
  const stale = await publish({ user: COACH, request: { ...req(w, ["wb_aaaaaaaa01"]), version: 2 }, deps: w.deps });
  assert.strictEqual(stale.status, 409);
  assert.strictEqual(stale.body.code, "stale_version");
  w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")], routes: {} });
  assert.strictEqual((await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps })).status, 403);
  const bad = item("wb_aaaaaaaa01", "2026-12-17");
  bad.steps[0].target = { type: "pace", min: 400, max: 300 };
  w = world({ items: [bad] });
  assert.strictEqual((await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps })).status, 422);
  w = mk();
  assert.strictEqual((await publish({ user: COACH, request: req(w, ["wb_not_in_draft"]), deps: w.deps })).status, 400);
  for (const w2 of [w]) assert.strictEqual(w2.log.creates.length, 0);
});

test("the credential route can't change between an unknown attempt and its retry", async () => {
  const { publish } = await core();
  const routes = { [ATH]: "coach" };
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")], routes });
  w.createBehaviour = () => "timeout";
  await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  routes[ATH] = "own";
  const out = await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps });
  assert.strictEqual(out.status, 409);
  assert.strictEqual(w.log.creates.length, 1);
});

test("rate limit per coach", async () => {
  const { publish, MAX_ATTEMPTS_PER_HOUR } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.deps.db.countRecentAttempts = async () => MAX_ATTEMPTS_PER_HOUR;
  assert.strictEqual((await publish({ user: COACH, request: req(w, ["wb_aaaaaaaa01"]), deps: w.deps })).status, 429);
});

test("mergePlanText", async () => {
  const { mergePlanText } = await core();
  assert.strictEqual(mergePlanText(null, "A"), "A");
  assert.strictEqual(mergePlanText("Rest", "A"), "A");
  assert.strictEqual(mergePlanText("A", "A"), "A");
  assert.strictEqual(mergePlanText("B", "A"), "B + A");
});
