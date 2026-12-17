// The workout-publish Edge Function's logic, against fake Supabase and Intervals.icu (no network).
// The fakes yield between calls (like real I/O), so Promise.all really interleaves two sends, and
// the fake publication table enforces what workout_builder.sql enforces (compare-and-set claims,
// accepted stays accepted, frozen payload, plan line once per publication).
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
const T0 = Date.parse("2026-12-16T10:00:00Z");

function item(uid, date, title = "Easy", minPace = 300) {
  return { uid, date, title, steps: [{ kind: "step", role: "steady", length: { type: "distance", meters: 10000 }, target: { type: "pace", min: minPace, max: 345 } }] };
}
const yieldNow = () => new Promise(r => setImmediate(r));
const clone = x => JSON.parse(JSON.stringify(x));

// A small in-memory world: one draft, publications (unique item_uid), plan_history, an Intervals calendar.
function world({ items, routes = { [ATH]: "coach" }, calendar = [], plan = {}, coaches = [COACH.email] } = {}) {
  const draft = { id: "11111111-1111-1111-1111-111111111111", owner_user_id: COACH.id, athlete_id: ATH, version: 3, items };
  const drafts = [draft];
  const pubs = new Map();
  let nextId = 1, nextEvent = 500, nextToken = 1;
  const log = { creates: [], lists: 0, merges: 0 };
  const w = {
    draft, drafts, pubs, plan, calendar, log, t: T0,
    createBehaviour: () => "ok", // "ok" | "timeout" | "http400" | "timeout-but-created"
    createGate: null,           // a promise the next createEvent waits for (to hold a send in flight)
    docFor: null,               // ev -> workout_doc returned with the event (default: the doc of what was sent)
    listOmitsDoc: false,
    thresholdPace: 4.4444447,   // the Run threshold pace in m/s (null = not set)
    sportFails: false,        // the day list leaves workout_doc out (then it is read by event id)
    getEventFails: false,
    dropMarker: false,          // Intervals.icu answers a create without our external_id
    planFails: false,
    listFails: false,
    edit(fn) { fn(draft.items); draft.version++; },  // what saving the draft does
  };
  const now = () => new Date(w.t);
  const free = p => !p.claimed_until || Date.parse(p.claimed_until) < w.t;
  const guard = (old, patch) => {   // workout_publications_guard
    if (old.status === "accepted" && patch.status && patch.status !== "accepted") throw new Error("an accepted workout stays accepted");
    if (["accepted", "uncertain", "pending"].includes(old.status) && patch.payload && JSON.stringify(sortKeys(patch.payload)) !== JSON.stringify(sortKeys(old.payload)))
      throw new Error("frozen payload");
    if (old.intervals_event_id && patch.intervals_event_id && patch.intervals_event_id !== old.intervals_event_id) throw new Error("event id set once");
  };
  const db = {
    getDraft: async id => { await yieldNow(); const d = drafts.find(x => x.id === id); return d ? clone(d) : null; },
    getPublication: async uid => { await yieldNow(); return pubs.has(uid) ? clone(pubs.get(uid)) : null; },
    insertPublication: async row => {
      await yieldNow();
      if (pubs.has(row.item_uid)) return null;
      const p = { id: "p" + nextId++, intervals_event_id: null, error: null, plan_text: null, ...clone(row) };
      pubs.set(row.item_uid, p);
      return clone(p);
    },
    claimPublication: async (uid, token, until) => {
      await yieldNow();
      const p = pubs.get(uid);
      if (!p || !["pending", "uncertain", "failed", "skipped_conflict"].includes(p.status) || !free(p)) return null;
      Object.assign(p, { claim_token: token, claimed_until: until });
      return clone(p);
    },
    updateClaimed: async (uid, token, patch) => {
      await yieldNow();
      const p = pubs.get(uid);
      if (!p || p.claim_token !== token) return null;
      guard(p, patch);
      Object.assign(p, clone(patch));
      return clone(p);
    },
    countRecentAttempts: async () => [...pubs.values()].reduce((n, p) => n + (p.attempts || 0), 0),
    mergePlanLine: async (uid, line) => {     // wb_merge_plan_line: one atomic step
      await yieldNow();
      if (w.planFails) throw new Error("db down");
      const p = pubs.get(uid);
      if (!p || p.status !== "accepted") throw new Error("only an accepted workout goes into the plan");
      const key = `${p.athlete_id}|${PD.planWeekKey(PD.sundayOf(p.day))}|${PD.weekdayOf(p.day)}`;
      if (p.plan_saved) return plan[key] ?? null;
      log.merges++;
      plan[key] = mergePlanText(plan[key], line);
      p.plan_saved = true; p.plan_text = line;
      return plan[key];
    },
  };
  let mergePlanText;
  const intervals = {
    listEvents: async (route, a, day) => {
      await yieldNow();
      log.lists++;
      if (w.listFails) throw new Error("Intervals.icu events -> HTTP 503");
      const day_ = calendar.filter(e => e.athlete === a && e.start_date_local.startsWith(day));
      return clone(w.listOmitsDoc ? day_.map(({ workout_doc, ...e }) => e) : day_);
    },
    getEvent: async (route, a, id) => {
      await yieldNow();
      log.gets = (log.gets || 0) + 1;
      if (w.getEventFails) throw new Error("Intervals.icu event -> HTTP 503");
      const e = calendar.find(x => x.athlete === a && String(x.id) === String(id));
      if (!e) throw new Error("Intervals.icu event -> HTTP 404");
      return clone(e);
    },
    createEvent: async (route, a, ev) => {
      log.creates.push({ route, a, ev: clone(ev) });
      const it = draft.items.find(i => i.uid === ev.external_id) || drafts.flatMap(d => d.items).find(i => i.uid === ev.external_id);
      if (it) sentSteps.set(ev.external_id, clone(it.steps));
      if (w.createGate) { const g = w.createGate; w.createGate = null; await g; }
      await yieldNow();
      const how = w.createBehaviour(ev);
      const upsert = () => {  // the fake keeps one event per external_id (Intervals.icu itself would add a second copy)
        const existing = calendar.find(e => e.athlete === a && e.external_id === ev.external_id);
        if (existing) { Object.assign(existing, ev); return existing; }
        const e = { id: nextEvent++, athlete: a, ...ev, workout_doc: w.docFor ? w.docFor(ev) : docOfSent(ev) };
        calendar.push(e);
        return e;
      };
      if (how === "http400") return { ok: false, definite: true, error: "Intervals.icu answered HTTP 400" };
      if (how === "timeout") return { ok: false, definite: false, error: "no answer from Intervals.icu" };
      if (how === "timeout-but-created") { upsert(); return { ok: false, definite: false, error: "no answer from Intervals.icu" }; }
      const made = clone(upsert());
      if (w.dropMarker) delete made.external_id;
      return { ok: true, event: made };
    },
    getAthlete: async () => ({ icu_garmin_upload_workouts: true, icu_garmin_training: false }),
    getSportSettings: async () => {
      log.sport = (log.sport || 0) + 1;
      if (w.sportFails) throw new Error("Intervals.icu sport settings -> HTTP 503");
      return [{ types: ["Ride", "VirtualRide"], threshold_pace: null }, { types: ["Run", "VirtualRun", "TrailRun"], threshold_pace: w.thresholdPace }];
    },
  };
  // What Intervals.icu would parse from the text sent: the steps of the draft item as it was sent.
  const sentSteps = new Map();
  const docOfSent = ev => docOf(sentSteps.get(ev.external_id) || []);
  w.ready = core().then(m => { mergePlanText = m.mergePlanText; });
  w.deps = { db, intervals, isCoach: async e => coaches.includes(e), routeFor: a => routes[a] || null, WS, PD, now, newToken: () => "tok-" + nextToken++ };
  w.later = s => { w.t += s * 1000; };
  return w;
}
// A workout_doc as Intervals.icu returns it for these steps (single steps and repeats).
function docOf(steps) {
  const st = s => s.kind === "repeat" ? { reps: s.reps, steps: s.steps.map(st) } : {
    ...(s.length.type === "distance" ? { distance: s.length.meters } : s.length.type === "time" ? { duration: s.length.seconds } : {}),
    ...(s.target && s.target.type === "pace" ? { pace: { start: s.target.min, end: s.target.max, units: "secs/km" } } : {}),
    intensity: { warmup: "warmup", cooldown: "cooldown", recovery: "recovery" }[s.role] || "active",
  };
  return { steps: steps.map(st) };
}
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])]));
  return v;
}

const req = (w, uids, extra = {}) => ({ draftId: w.draft.id, version: w.draft.version, itemUids: uids, ...extra });
async function send(w, uids, extra) {
  const { publish } = await core();
  await w.ready;
  return publish({ user: COACH, request: req(w, uids, extra), deps: w.deps });
}
const PLAN_THU = `${ATH}|2026-12-12|4`; // Thursday 17 Dec, week keyed by Saturday 12 Dec

// ---------------------------------------------------------------- the basic path
test("publishes, writes the plan for that runner only, returns the plan text, reports Garmin first", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Easy 10k")] });
  w.docFor = () => undefined;   // the create's answer has no workout_doc
  const out = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(out.status, 200);
  const r = out.body.results[0];
  assert.strictEqual(r.status, "accepted");
  assert.strictEqual(r.planSaved, true);
  assert.deepStrictEqual(r.plan, { weekStart: "2026-12-12", weekday: 4, text: "Easy 10k: 10 km @5:00-5:45" });
  assert.strictEqual(r.readBack, "missing", "no workout_doc came back: not reported as validated");
  assert.deepStrictEqual(out.body.garmin, { uploadWorkouts: true, training: false });
  const sent = w.log.creates[0].ev;
  assert.strictEqual(sent.external_id, "wb_aaaaaaaa01");
  assert.strictEqual(sent.uid, undefined, "Intervals.icu replaces uid with its own: identity goes in external_id");
  assert.strictEqual(sent.start_date_local, "2026-12-17T00:00:00");
  assert.strictEqual(sent.description, "Main set\n- 10km 5:00-5:45/km Pace intensity=active\n");
  assert.deepStrictEqual(Object.keys(w.plan), [PLAN_THU]);
  const p = w.pubs.get("wb_aaaaaaaa01");
  assert.deepStrictEqual([p.status, p.claim_token, p.claimed_until, p.attempts], ["accepted", null, null, 1]);
  assert.deepStrictEqual(p.payload, { date: "2026-12-17", title: "Easy 10k", steps: w.draft.items[0].steps });
});

test("read-back: a matching workout_doc is ok, a different one is reported", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.docFor = () => ({ steps: [{ distance: 10000, pace: { start: 300, end: 345, units: "secs/km" } }] });
  const okay = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  const w2 = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w2.docFor = () => ({ steps: [{ distance: 8000, pace: { start: 300, end: 345, units: "secs/km" } }] });
  const diff = (await send(w2, ["wb_aaaaaaaa01"])).body.results[0];
  assert.strictEqual(okay.readBack, "ok");
  assert.strictEqual(okay.readBackDiffs, undefined);
  assert.strictEqual(diff.readBack, "different");
  assert.ok(diff.readBackDiffs.length);
});

test("a second tap or retry does not send again", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  await send(w, ["wb_aaaaaaaa01"]);
  const again = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(again.body.results[0].status, "accepted");
  assert.strictEqual(again.body.results[0].plan.text, "Easy: 10 km @5:00-5:45", "the authoritative text comes back again");
  assert.strictEqual(again.body.results[0].readBack, "unknown", "not read in this call: structure not verified");
  assert.strictEqual(w.log.creates.length, 1);
  assert.strictEqual(w.log.merges, 1);
});

test("an unknown outcome is uncertain, held for a minute, then reconciled by its uid, not resent", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout-but-created";
  const first = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(first.body.results[0].status, "uncertain");
  assert.strictEqual(first.body.results[0].planSaved, undefined);
  w.createBehaviour = () => "ok";
  const soon = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(soon.body.results[0].status, "in_progress", "within the hold: neither sent nor called failed");
  w.later(61);
  const second = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(second.body.results[0].status, "accepted");
  assert.strictEqual(w.log.creates.length, 1, "found by its uid, so no second create");
  assert.strictEqual(w.calendar.length, 1);
  assert.strictEqual(second.body.results[0].planSaved, true);
});

test("default: an unknown outcome that isn't found is NOT sent again (same-uid upsert not verified)", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout";
  await send(w, ["wb_aaaaaaaa01"]);
  w.createBehaviour = () => "ok";
  for (let i = 0; i < 3; i++) {
    w.later(61);
    const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
    assert.strictEqual(r.status, "uncertain");
    assert.strictEqual(r.code, "not_found_yet");
  }
  assert.strictEqual(w.log.creates.length, 1, "only the first attempt");
  assert.strictEqual(w.pubs.get("wb_aaaaaaaa01").status, "uncertain");
  // a crash mid-send (claim expired, nothing on the calendar) is not re-sent either
  const w2 = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w2.createGate = new Promise(() => {});
  send(w2, ["wb_aaaaaaaa01"]);
  for (let i = 0; i < 20; i++) await yieldNow();
  w2.later(121);
  assert.strictEqual((await send(w2, ["wb_aaaaaaaa01"])).body.results[0].code, "not_found_yet");
  assert.strictEqual(w2.log.creates.length, 1);
});

test("if Intervals.icu can't be read back, an uncertain workout stays uncertain and nothing is sent", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout";
  await send(w, ["wb_aaaaaaaa01"]);
  w.later(61);
  w.listFails = true;
  const out = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(out.body.results[0].status, "uncertain");
  assert.strictEqual(w.log.creates.length, 1);
});

test("a definite refusal is failed, not uncertain", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "http400";
  const out = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(out.body.results[0].status, "failed");
  assert.match(out.body.results[0].error, /HTTP 400/);
  assert.deepStrictEqual(w.plan, {});
});

// ---------------------------------------------------------------- 1. frozen attempt
for (const [what, change] of [
  ["date", items => { items[0].date = "2026-12-18"; }],
  ["pace", items => { items[0].steps[0].target.min = 280; }],
  ["reps", items => { items[0].steps = [{ kind: "repeat", reps: 3, steps: [items[0].steps[0]] }]; }],
]) {
  test(`uncertain, then the ${what} is edited: the ORIGINAL is reconciled first and the edit is not sent under that uid`, async () => {
    const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Tempo")] });
    w.createBehaviour = () => "timeout-but-created";
    await send(w, ["wb_aaaaaaaa01"]);
    w.edit(change);
    w.createBehaviour = () => "ok";
    w.later(61);
    const out = await send(w, ["wb_aaaaaaaa01"]);
    const r = out.body.results[0];
    assert.strictEqual(r.status, "accepted");
    assert.strictEqual(r.code, "changed_after_send");
    assert.strictEqual(r.date, "2026-12-17", "the original day");
    assert.strictEqual(w.log.creates.length, 1, "the edit was not sent");
    assert.deepStrictEqual(Object.keys(w.plan), [PLAN_THU]);
    assert.strictEqual(w.plan[PLAN_THU], "Tempo: 10 km @5:00-5:45", "the plan has the original, not the edit");
  });

  test(`uncertain and not found, then the ${what} is edited: still uncertain, nothing sent`, async () => {
    const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Tempo")] });
    w.createBehaviour = () => "timeout";
    await send(w, ["wb_aaaaaaaa01"]);
    const before = clone(w.pubs.get("wb_aaaaaaaa01").payload);
    w.edit(change);
    w.createBehaviour = () => "ok";
    w.later(61);
    const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
    assert.strictEqual(r.status, "uncertain");
    assert.strictEqual(r.code, "changed_while_uncertain");
    assert.strictEqual(w.log.creates.length, 1);
    assert.deepStrictEqual(w.pubs.get("wb_aaaaaaaa01").payload, before, "the attempt stays bound to what was sent");
    assert.deepStrictEqual(w.plan, {});
  });
}

test("accepted, then edited: nothing is sent; a missing plan line is repaired with the original", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Tempo")] });
  w.planFails = true;
  await send(w, ["wb_aaaaaaaa01"]);
  w.planFails = false;
  w.edit(items => { items[0].title = "Tempo 12k"; items[0].steps[0].length.meters = 12000; });
  const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  assert.strictEqual(r.status, "accepted");
  assert.strictEqual(r.code, "changed_after_send");
  assert.strictEqual(w.log.creates.length, 1);
  assert.strictEqual(w.plan[PLAN_THU], "Tempo: 10 km @5:00-5:45");
});

test("failed (definitely not created), then edited: the new workout is sent", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Tempo")] });
  w.createBehaviour = () => "http400";
  await send(w, ["wb_aaaaaaaa01"]);
  w.edit(items => { items[0].steps[0].target.min = 290; });
  w.createBehaviour = () => "ok";
  const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  assert.strictEqual(r.status, "accepted");
  assert.match(w.log.creates[1].ev.description, /4:50-5:45/);
  assert.strictEqual(w.pubs.get("wb_aaaaaaaa01").payload.steps[0].target.min, 290);
});

test("relaunch after a crash mid-send: the expired claim is taken over and the day is read back first", async () => {
  // crashed after Intervals.icu created it, before the row was updated
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createGate = new Promise(() => {}); // never answers: the "crashed" call hangs forever
  w.createBehaviour = () => "ok";
  send(w, ["wb_aaaaaaaa01"]);
  for (let i = 0; i < 20; i++) await yieldNow();
  w.calendar.push({ id: 900, athlete: ATH, external_id: "wb_aaaaaaaa01", category: "WORKOUT", type: "Run", name: "Easy", start_date_local: "2026-12-17T00:00:00", workout_doc: docOf(item("x", "2026-12-17").steps) });
  assert.strictEqual(w.pubs.get("wb_aaaaaaaa01").status, "pending");
  const blocked = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(blocked.body.results[0].status, "in_progress", "a live claim blocks a second sender");
  w.later(121);
  const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  assert.strictEqual(r.status, "accepted");
  assert.strictEqual(r.eventId, "900");
  assert.strictEqual(w.log.creates.length, 1, "not sent a second time");
});

// After a crash mid-send, the event is adopted only if exactly one event on that day carries our
// external_id AND it is a Run WORKOUT with the same date, name and steps: none, several, a difference
// or steps that can't be read stay uncertain, nothing is sent and the plan is not written.
async function crashedThenFound(events) {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createGate = new Promise(() => {});
  w.createBehaviour = () => "ok";
  send(w, ["wb_aaaaaaaa01"]);
  for (let i = 0; i < 20; i++) await yieldNow();
  for (const e of events) w.calendar.push({ athlete: ATH, category: "WORKOUT", type: "Run", start_date_local: "2026-12-17T00:00:00", workout_doc: docOf(item("x", "2026-12-17").steps), ...e });
  w.later(121);
  return { w, r: (await send(w, ["wb_aaaaaaaa01"])).body.results[0] };
}
test("reconcile: two events carry our external_id -> uncertain (ambiguous), not adopted, nothing sent", async () => {
  const { w, r } = await crashedThenFound([{ id: 901, external_id: "wb_aaaaaaaa01", name: "Easy" }, { id: 902, external_id: "wb_aaaaaaaa01", name: "Easy" }]);
  assert.deepStrictEqual([r.status, r.code, r.eventId], ["uncertain", "ambiguous", undefined]);
  assert.strictEqual(w.pubs.get("wb_aaaaaaaa01").intervals_event_id ?? null, null);
  assert.strictEqual(w.log.creates.length, 1);
});
test("reconcile: our external_id on an event with another name -> uncertain (mismatch), not adopted", async () => {
  const { w, r } = await crashedThenFound([{ id: 901, external_id: "wb_aaaaaaaa01", name: "Renamed in Intervals" }]);
  assert.deepStrictEqual([r.status, r.code], ["uncertain", "mismatch"]);
  assert.strictEqual(w.log.creates.length, 1);
});
test("reconcile: Intervals.icu's own uid is never taken as ours (only external_id counts)", async () => {
  const { w, r } = await crashedThenFound([{ id: 901, uid: "wb_aaaaaaaa01", name: "Easy" }]);
  assert.deepStrictEqual([r.status, r.code], ["uncertain", "not_found_yet"]);
  assert.strictEqual(w.log.creates.length, 1, "not sent again (nothing is ever re-sent automatically)");
});

for (const [what, change] of [
  ["pace", d => { d.steps[0].pace.start = 290; }],
  ["distance", d => { d.steps[0].distance = 12000; }],
  ["step type", d => { d.steps[0].intensity = "recovery"; }],
  ["an extra step", d => { d.steps.push({ duration: 60, intensity: "active" }); }],
]) {
  test(`reconcile: same marker, name and day but a different ${what} -> uncertain (mismatch), plan not written`, async () => {
    const doc = docOf(item("x", "2026-12-17").steps);
    change(doc);
    const { w, r } = await crashedThenFound([{ id: 901, external_id: "wb_aaaaaaaa01", name: "Easy", workout_doc: doc }]);
    assert.deepStrictEqual([r.status, r.code], ["uncertain", "mismatch"]);
    assert.ok(r.readBackDiffs && r.readBackDiffs.length, "says what differs");
    assert.strictEqual(w.pubs.get("wb_aaaaaaaa01").intervals_event_id ?? null, null);
    assert.strictEqual(w.log.merges, 0, "the dashboard plan is not written");
    assert.deepStrictEqual(w.plan, {});
    assert.strictEqual(w.log.creates.length, 1);
  });
}
for (const [what, e] of [["a note", { category: "NOTE" }], ["a ride", { type: "Ride" }]]) {
  test(`reconcile: our marker on ${what} -> uncertain (mismatch), not adopted`, async () => {
    const { w, r } = await crashedThenFound([{ id: 901, external_id: "wb_aaaaaaaa01", name: "Easy", ...e }]);
    assert.deepStrictEqual([r.status, r.code], ["uncertain", "mismatch"]);
    assert.strictEqual(w.log.merges, 0);
  });
}
test("reconcile: the day list leaves out the steps -> read by event id, compared, then adopted", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout-but-created";
  await send(w, ["wb_aaaaaaaa01"]);
  w.listOmitsDoc = true;
  w.later(61);
  const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  assert.deepStrictEqual([r.status, r.readBack], ["accepted", "ok"]);
  assert.strictEqual(w.log.gets, 1);
  assert.strictEqual(w.log.merges, 1);
  assert.strictEqual(w.log.creates.length, 1);
});
test("reconcile: the steps can't be read by event id -> uncertain (unverified), plan not written", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout-but-created";
  await send(w, ["wb_aaaaaaaa01"]);
  w.listOmitsDoc = true;
  w.getEventFails = true;
  w.later(61);
  const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  assert.deepStrictEqual([r.status, r.code], ["uncertain", "unverified"]);
  assert.strictEqual(w.log.merges, 0);
  assert.strictEqual(w.log.creates.length, 1);
  w.getEventFails = false;                      // a later look can still adopt it
  w.later(61);
  assert.strictEqual((await send(w, ["wb_aaaaaaaa01"])).body.results[0].status, "accepted");
  assert.strictEqual(w.log.creates.length, 1);
});
test("reconcile: found by marker but without any steps -> uncertain (unverified)", async () => {
  const { w, r } = await crashedThenFound([{ id: 901, external_id: "wb_aaaaaaaa01", name: "Easy", workout_doc: null }]);
  assert.deepStrictEqual([r.status, r.code], ["uncertain", "unverified"]);
  assert.strictEqual(w.log.merges, 0);
});
test("a create whose answer lacks our marker: accepted once with its event id, a warning, never re-sent", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.dropMarker = true;
  const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  assert.strictEqual(r.status, "accepted");
  assert.strictEqual(r.markerMissing, true);
  assert.match(r.warning, /did not keep this workout's id/);
  assert.strictEqual(r.eventId, "500");
  assert.strictEqual(w.pubs.get("wb_aaaaaaaa01").intervals_event_id, "500");
  assert.strictEqual((await send(w, ["wb_aaaaaaaa01"])).body.results[0].status, "accepted");
  assert.strictEqual(w.log.creates.length, 1);
});
test("a normal create keeps its marker: no warning", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  assert.strictEqual(r.status, "accepted");
  assert.strictEqual(r.markerMissing, undefined);
});
test("the retry bypass is gone: the function has no INTERVALS_RETRY_VERIFIED or retryVerified", async () => {
  for (const f of ["publish-core.mjs", "index.ts"]) {
    const src = fs.readFileSync(path.join(__dirname, "../supabase/functions/workout-publish", f), "utf8");
    assert.doesNotMatch(src, /RETRY_VERIFIED|retryVerified/, f);
  }
});

// ---------------------------------------------------------------- 2. concurrency
test("two simultaneous sends of a new workout: exactly one create", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  const [a, b] = await Promise.all([send(w, ["wb_aaaaaaaa01"]), send(w, ["wb_aaaaaaaa01"])]);
  const statuses = [a.body.results[0].status, b.body.results[0].status].sort();
  assert.deepStrictEqual(statuses, ["accepted", "in_progress"]);
  assert.strictEqual(w.log.creates.length, 1);
  assert.strictEqual(w.log.merges, 1);
});

test("two simultaneous retries of an uncertain workout: one reconciles, the other waits", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout-but-created";
  await send(w, ["wb_aaaaaaaa01"]);
  w.createBehaviour = () => "ok";
  w.later(61);
  const outs = await Promise.all([1, 2, 3].map(() => send(w, ["wb_aaaaaaaa01"])));
  assert.deepStrictEqual(outs.map(o => o.body.results[0].status).sort(), ["accepted", "in_progress", "in_progress"]);
  assert.strictEqual(w.log.creates.length, 1, "found by its marker: never sent twice");
  assert.strictEqual(w.log.merges, 1);
});

test("a late writer whose claim expired can't overwrite the newer result (accepted stays accepted)", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  let releaseA;
  w.createGate = new Promise(r => { releaseA = r; });
  w.createBehaviour = () => "ok";
  const a = send(w, ["wb_aaaaaaaa01"]);
  for (let i = 0; i < 20; i++) await yieldNow();
  w.later(121);                                 // A's claim expires while its request is in flight
  const b = (await send(w, ["wb_aaaaaaaa01"])).body.results[0]; // B takes over: not on the calendar yet
  assert.deepStrictEqual([b.status, b.code], ["uncertain", "not_found_yet"], "B never re-sends");
  releaseA();                                   // A's create lands, but A no longer holds the claim
  const ra = (await a).body.results[0];
  assert.strictEqual(ra.status, "uncertain", "A reports what it knows and writes nothing");
  assert.strictEqual(w.pubs.get("wb_aaaaaaaa01").status, "uncertain");
  assert.strictEqual(w.log.merges, 0);
  w.later(61);
  const c = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];  // a later look finds A's event
  assert.strictEqual(c.status, "accepted");
  assert.strictEqual(w.log.creates.length, 1);
  assert.strictEqual(w.log.merges, 1);
});

test("the same uid in two drafts sent at the same time: the loser learns nothing about the other draft's row", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Mine")] });
  const other = { id: "22222222-2222-2222-2222-222222222222", owner_user_id: COACH.id, athlete_id: ATH, version: 1, items: [item("wb_aaaaaaaa01", "2026-12-18", "Other")] };
  w.drafts.push(other);
  const { publish } = await core(); await w.ready;
  const run = d => publish({ user: COACH, request: { draftId: d.id, version: d.version, itemUids: ["wb_aaaaaaaa01"] }, deps: w.deps });
  const [a, b] = await Promise.all([run(w.draft), run(other)]);
  const rs = [a.body.results[0], b.body.results[0]];
  const won = rs.filter(r => r.status === "accepted"), lost = rs.filter(r => r.status !== "accepted");
  assert.strictEqual(won.length, 1);
  assert.strictEqual(lost.length, 1);
  assert.strictEqual(lost[0].code === "other_draft" || lost[0].status === "in_progress", true);
  assert.strictEqual(lost[0].eventId, undefined, "no event id of the other draft");
  assert.strictEqual(lost[0].plan, undefined, "no plan text of the other draft");
  assert.strictEqual(w.log.creates.length, 1);
  // and after the race, the losing draft is refused outright (its prior lookup sees the other draft's row)
  const loser = won[0] === rs[0] ? other : w.draft;
  const again = await run(loser);
  assert.strictEqual(again.status, 409);
  assert.strictEqual(w.log.creates.length, 1);
});

test("lost insert race to another draft's row with the same uid: refused, that row untouched", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  const other = { id: "22222222-2222-2222-2222-222222222222", owner_user_id: COACH.id, athlete_id: ATH, version: 1, items: [item("wb_aaaaaaaa01", "2026-12-17")] };
  w.drafts.push(other);
  w.createBehaviour = () => "http400";
  const { publish } = await core(); await w.ready;
  await publish({ user: COACH, request: { draftId: other.id, version: 1, itemUids: ["wb_aaaaaaaa01"] }, deps: w.deps }); // other draft's row: failed
  // our call read "no prior row" before that insert happened: simulate by hiding it from getPublication once
  const realGet = w.deps.db.getPublication; let hidden = true;
  w.deps.db.getPublication = async uid => { if (hidden) { hidden = false; return null; } return realGet(uid); };
  const before = clone(w.pubs.get("wb_aaaaaaaa01"));
  const r = (await publish({ user: COACH, request: { draftId: w.draft.id, version: w.draft.version, itemUids: ["wb_aaaaaaaa01"] }, deps: w.deps })).body.results[0];
  assert.strictEqual(r.code, "other_draft");
  const after = w.pubs.get("wb_aaaaaaaa01");
  assert.deepStrictEqual({ ...after, claim_token: null, claimed_until: null }, { ...before, claim_token: null, claimed_until: null });
  assert.strictEqual(after.claim_token, null);
  assert.strictEqual(w.log.creates.length, 1);
});

test("the same uid twice in one request is refused; the cap counts this request's workouts", async () => {
  const { MAX_ATTEMPTS_PER_HOUR } = await core();
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17"), item("wb_aaaaaaaa02", "2026-12-18")] });
  assert.strictEqual((await send(w, ["wb_aaaaaaaa01", "wb_aaaaaaaa01"])).status, 400);
  w.deps.db.countRecentAttempts = async () => MAX_ATTEMPTS_PER_HOUR - 1;
  assert.strictEqual((await send(w, ["wb_aaaaaaaa01", "wb_aaaaaaaa02"])).status, 429);
  assert.strictEqual((await send(w, ["wb_aaaaaaaa01"])).status, 200);
});

test("a draft holding the same uid twice is refused", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17"), item("wb_aaaaaaaa01", "2026-12-18")] });
  assert.strictEqual((await send(w, ["wb_aaaaaaaa01"])).status, 422);
  assert.strictEqual(w.log.creates.length, 0);
});

// ---------------------------------------------------------------- collisions
test("a day with another workout: nothing is sent until the coach picks add or skip", async () => {
  const cal = [{ id: 9, athlete: ATH, uid: "someone-else", category: "WORKOUT", name: "Long run", start_date_local: "2026-12-18T00:00:00" }];
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17"), item("wb_aaaaaaaa02", "2026-12-18")], calendar: cal });
  const asked = await send(w, ["wb_aaaaaaaa01", "wb_aaaaaaaa02"]);
  assert.strictEqual(asked.status, 409);
  assert.deepStrictEqual(asked.body.conflicts, [{ uid: "wb_aaaaaaaa02", date: "2026-12-18", existing: ["Long run"] }]);
  assert.strictEqual(w.log.creates.length, 0);
  assert.strictEqual(w.pubs.size, 0);

  const skipped = await send(w, ["wb_aaaaaaaa01", "wb_aaaaaaaa02"], { collision: "skip" });
  assert.deepStrictEqual(skipped.body.results.map(r => r.status), ["accepted", "skipped_conflict"]);
  assert.strictEqual(w.log.creates.length, 1);

  const added = await send(w, ["wb_aaaaaaaa02"], { collision: "add" });
  assert.strictEqual(added.body.results[0].status, "accepted");
  assert.strictEqual(w.calendar.filter(e => e.start_date_local.startsWith("2026-12-18")).length, 2); // added, the other one untouched
});

test("skip never applies to a workout whose earlier send is unknown: it is reconciled instead", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.createBehaviour = () => "timeout-but-created";
  await send(w, ["wb_aaaaaaaa01"]);
  w.calendar.push({ id: 9, athlete: ATH, uid: "someone-else", category: "WORKOUT", name: "Long run", start_date_local: "2026-12-17T00:00:00" });
  w.later(61);
  const plain = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(plain.status, 200, "an uncertain workout isn't held back by the collision question");
  assert.strictEqual(plain.body.results[0].status, "accepted");
  const w2 = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w2.createBehaviour = () => "timeout";
  await send(w2, ["wb_aaaaaaaa01"]);
  w2.calendar.push({ id: 9, athlete: ATH, uid: "someone-else", category: "WORKOUT", name: "Long run", start_date_local: "2026-12-17T00:00:00" });
  w2.later(61);
  w2.createBehaviour = () => "ok";
  const r = (await send(w2, ["wb_aaaaaaaa01"], { collision: "skip" })).body.results[0];
  assert.notStrictEqual(r.status, "skipped_conflict");
  assert.notStrictEqual(w2.pubs.get("wb_aaaaaaaa01").status, "skipped_conflict");
});

test("preflight is read-only and reports conflicts, both Garmin switches and earlier attempts", async () => {
  const cal = [{ id: 9, athlete: ATH, uid: "someone-else", category: "WORKOUT", name: "Long run", start_date_local: "2026-12-18T00:00:00" }];
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17"), item("wb_aaaaaaaa02", "2026-12-18")], calendar: cal });
  w.createBehaviour = () => "timeout";
  await send(w, ["wb_aaaaaaaa01"]);
  const pubsBefore = clone([...w.pubs.values()]);
  w.edit(items => { items[0].title = "Changed"; });
  const out = await send(w, ["wb_aaaaaaaa01", "wb_aaaaaaaa02"], { preflight: true });
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(out.body.garmin, { uploadWorkouts: true, training: false });
  assert.deepStrictEqual(out.body.conflicts.map(c => c.uid), ["wb_aaaaaaaa02"]);
  assert.deepStrictEqual(out.body.items, [{ uid: "wb_aaaaaaaa01", status: "uncertain", changed: true }, { uid: "wb_aaaaaaaa02", status: null, changed: false }]);
  assert.strictEqual(w.log.creates.length, 1);
  assert.deepStrictEqual([...w.pubs.values()], pubsBefore);
});

// ---------------------------------------------------------------- 3. plan
test("the plan keeps what the coach already wrote for that day", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "Tempo")], plan: { [PLAN_THU]: "Strength 20'" } });
  const r = (await send(w, ["wb_aaaaaaaa01"])).body.results[0];
  assert.strictEqual(w.plan[PLAN_THU], "Strength 20' + Tempo: 10 km @5:00-5:45");
  assert.strictEqual(r.plan.text, w.plan[PLAN_THU]);
});

test("two workouts for the same day sent at the same time: both lines are kept", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17", "AM"), item("wb_aaaaaaaa02", "2026-12-17", "PM")], plan: { [PLAN_THU]: "Strength" } });
  await Promise.all([send(w, ["wb_aaaaaaaa01"], { collision: "add" }), send(w, ["wb_aaaaaaaa02"], { collision: "add" })]);
  assert.match(w.plan[PLAN_THU], /^Strength \+ (AM|PM): .* \+ (AM|PM): /);
  assert.ok(w.plan[PLAN_THU].includes("AM: ") && w.plan[PLAN_THU].includes("PM: "));
});

test("a failed plan save is repaired on the next call without sending the workout again", async () => {
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  w.planFails = true;
  const first = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(first.body.results[0].status, "accepted");
  assert.strictEqual(first.body.results[0].planSaved, false);
  assert.match(first.body.results[0].planError, /Repair plan/);
  w.planFails = false;
  const second = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(second.body.results[0].planSaved, true);
  assert.strictEqual(w.log.creates.length, 1);
});

// ---------------------------------------------------------------- refusals
test("refuses: not logged in, not a coach, someone else's draft, stale version, unlisted runner, invalid item", async () => {
  const { publish } = await core();
  const run = async (w, user, request) => { await w.ready; return publish({ user, request, deps: w.deps }); };
  const mk = () => world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
  let w = mk();
  assert.strictEqual((await run(w, null, req(w, ["wb_aaaaaaaa01"]))).status, 401);
  assert.strictEqual((await run(w, { id: "u2", email: "runner@example.com" }, req(w, ["wb_aaaaaaaa01"]))).status, 403);
  w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")], coaches: [COACH.email, "other@example.com"] });
  assert.strictEqual((await run(w, { id: "u-other", email: "other@example.com" }, req(w, ["wb_aaaaaaaa01"]))).status, 404);
  w = mk();
  const stale = await run(w, COACH, { ...req(w, ["wb_aaaaaaaa01"]), version: 2 });
  assert.strictEqual(stale.status, 409);
  assert.strictEqual(stale.body.code, "stale_version");
  w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")], routes: {} });
  assert.strictEqual((await run(w, COACH, req(w, ["wb_aaaaaaaa01"]))).status, 403);
  const bad = item("wb_aaaaaaaa01", "2026-12-17");
  bad.steps[0].target = { type: "pace", min: 400, max: 300 };
  w = world({ items: [bad] });
  assert.strictEqual((await run(w, COACH, req(w, ["wb_aaaaaaaa01"]))).status, 422);
  w = mk();
  assert.strictEqual((await run(w, COACH, req(w, ["wb_not_in_draft"]))).status, 400);
  assert.strictEqual(w.log.creates.length, 0);
});

test("the credential route can't change between an unknown attempt and its retry", async () => {
  const routes = { [ATH]: "coach" };
  const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")], routes });
  w.createBehaviour = () => "timeout";
  await send(w, ["wb_aaaaaaaa01"]);
  routes[ATH] = "own";
  w.later(61);
  const out = await send(w, ["wb_aaaaaaaa01"]);
  assert.strictEqual(out.status, 409);
  assert.strictEqual(w.log.creates.length, 1);
});

test("mergePlanText and canonical", async () => {
  const { mergePlanText, canonical } = await core();
  assert.strictEqual(mergePlanText(null, "A"), "A");
  assert.strictEqual(mergePlanText("Rest", "A"), "A");
  assert.strictEqual(mergePlanText("A", "A"), "A");
  assert.strictEqual(mergePlanText("B", "A"), "B + A");
  assert.strictEqual(canonical({ b: 1, a: [{ d: 2, c: 3 }] }), canonical({ a: [{ c: 3, d: 2 }], b: 1 }));
  assert.notStrictEqual(canonical({ a: [1, 2] }), canonical({ a: [2, 1] }));
});

// ---------------------------------------------------------------- threshold pace preflight
test("preflight: a paced workout reports the runner's Threshold Pace as set / missing / unknown", async () => {
  for (const [setup, want] of [[w => {}, "set"], [w => { w.thresholdPace = null; }, "missing"], [w => { w.sportFails = true; }, "unknown"]]) {
    const w = world({ items: [item("wb_aaaaaaaa01", "2026-12-17")] });
    setup(w);
    const out = await send(w, ["wb_aaaaaaaa01"], { preflight: true });
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.body.thresholdPace, want);
    assert.strictEqual(w.log.creates.length, 0, "preflight never sends");
  }
});
test("preflight: a by-feel workout (no pace targets) doesn't check Threshold Pace", async () => {
  const it = item("wb_aaaaaaaa01", "2026-12-17");
  it.steps[0].target = { type: "open" };
  const w = world({ items: [it] });
  w.thresholdPace = null;
  const out = await send(w, ["wb_aaaaaaaa01"], { preflight: true });
  assert.strictEqual(out.body.thresholdPace, null);
  assert.strictEqual(w.log.sport || 0, 0);
});
