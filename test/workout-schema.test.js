const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const WS = require("../workout-schema");

const step = (role, length, target = { type: "open" }) => ({ kind: "step", role, length, target });
const time = seconds => ({ type: "time", seconds });
const dist = meters => ({ type: "distance", meters });
const pace = (a, b = a) => ({ type: "pace", min: WS.parsePace(a), max: WS.parsePace(b) });
const rep = (reps, ...steps) => ({ kind: "repeat", reps, steps });
const item = (steps, extra = {}) => ({ uid: "wb_test0001", date: "2026-12-16", title: "Test", steps, ...extra });

// The ladder that was pushed to Intervals.icu on 16 Dec 2026, as a draft.
const ladder = item([
  step("warmup", time(900), pace("5:00", "5:45")),
  step("work", time(600), pace("4:27", "4:33")),
  rep(2, step("work", time(240), pace("4:12", "4:18")), step("recovery", time(60), pace("5:30", "7:00"))),
  rep(3, step("work", time(120), pace("3:57", "4:03")), step("recovery", time(60), pace("5:30", "7:00"))),
  rep(4, step("work", time(30), pace("3:20", "3:45")), step("recovery", time(60), pace("5:30", "7:00"))),
  step("cooldown", time(600), pace("5:00", "5:45")),
], { title: "Intervals ladder" });

test("acceptance: 15' warm-up + 3 x (2' @4:00 + 1' easy) is 24 min, no invented cool-down or easy pace", () => {
  const w = item([step("warmup", time(900)), rep(3, step("work", time(120), pace("4:00")), step("recovery", time(60)))]);
  assert.deepStrictEqual(WS.blockingErrors(w), []);
  const t = WS.totals(w);
  assert.strictEqual(t.seconds, 24 * 60);
  assert.strictEqual(t.distanceUnknown, true); // easy parts have no pace: distance is not guessed
  assert.strictEqual(w.steps.filter(s => s.role === "cooldown").length, 0);
  const text = WS.toIntervalsText(w);
  assert.strictEqual(text, "Warmup\n- 15m intensity=warmup\n\n3x\n- 2m 4:00/km Pace intensity=active\n- 1m intensity=recovery\n");
});

test("acceptance: with an explicit 10' cool-down it is 34 min", () => {
  const w = item([step("warmup", time(900)), rep(3, step("work", time(120), pace("4:00")), step("recovery", time(60))), step("cooldown", time(600))]);
  assert.strictEqual(WS.totals(w).seconds, 34 * 60);
  assert.match(WS.toIntervalsText(w), /\n\nCooldown\n- 10m intensity=cooldown\n$/);
});

test("serializer writes the ladder text verified live, with every step typed (intensity=, CLAUDE.md)", () => {
  assert.strictEqual(WS.toIntervalsText(ladder), [
    "Warmup", "- 15m 5:00-5:45/km Pace intensity=warmup", "",
    "Main set", "- 10m 4:27-4:33/km Pace intensity=active", "",
    "2x", "- 4m 4:12-4:18/km Pace intensity=active", "- 1m 5:30-7:00/km Pace intensity=recovery", "",
    "3x", "- 2m 3:57-4:03/km Pace intensity=active", "- 1m 5:30-7:00/km Pace intensity=recovery", "",
    "4x", "- 30s 3:20-3:45/km Pace intensity=active", "- 1m 5:30-7:00/km Pace intensity=recovery", "",
    "Cooldown", "- 10m 5:00-5:45/km Pace intensity=cooldown", "",
  ].join("\n"));
});

test("read-back: the ladder matches what Intervals.icu parsed (workout_doc fixture)", () => {
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/intervals-ladder-workout-doc.json"), "utf8"));
  assert.deepStrictEqual(WS.compareWithDoc(ladder, doc), []);
  // and a changed rep count or pace is reported, not ignored
  const changed = JSON.parse(JSON.stringify(ladder));
  changed.steps[2].reps = 5;
  changed.steps[1].target.max = 275;
  const diffs = WS.compareWithDoc(changed, doc);
  assert.ok(diffs.some(d => /5 repeats came back as 2/.test(d)));
  assert.ok(diffs.some(d => /steps\.1: target/.test(d)));
});

test("read-back reports targets it cannot map instead of guessing them", () => {
  const diffs = WS.compareWithDoc(item([step("work", time(600))]), { steps: [{ duration: 600, hr: { start: 140, end: 150, units: "bpm" } }] });
  assert.ok(diffs.some(d => /heart-rate target/.test(d)));
});

test("distances are written in km (m means minutes in Intervals.icu), mixed time and distance totals", () => {
  const w = item([step("work", dist(400), pace("3:50", "3:55")), step("recovery", time(90)), step("steady", dist(12000), pace("5:00", "5:45"))]);
  assert.strictEqual(WS.toIntervalsText(w), "Main set\n- 0.4km 3:50-3:55/km Pace intensity=active\n- 1m30s intensity=recovery\n- 12km 5:00-5:45/km Pace intensity=active\n");
  const t = WS.totals(w);
  assert.strictEqual(t.meters, 12400);
  assert.strictEqual(t.seconds, 90);
  assert.strictEqual(t.estSeconds, Math.round(0.4 * 232.5 + 12 * 322.5)); // from the middle of each pace range
});

test("plan text for the dashboard", () => {
  assert.strictEqual(WS.toPlanText(ladder),
    "Intervals ladder: WU 15:00 @5:00-5:45 · 10:00 @4:27-4:33 · 2× (4:00 @4:12-4:18 + 1:00 @5:30-7:00) · " +
    "3× (2:00 @3:57-4:03 + 1:00 @5:30-7:00) · 4× (0:30 @3:20-3:45 + 1:00 @5:30-7:00) · CD 10:00 @5:00-5:45");
  assert.strictEqual(WS.toPlanText(item([step("recovery", time(60))], { title: "x" })), "x: 1:00 easy");
});

test("validation blocks bad values and never sends them", () => {
  const bad = item([
    step("work", time(3), pace("4:00")),
    step("work", time(60), { type: "pace", min: 300, max: 250 }),
    step("work", { type: "open" }, pace("4:00")),
    rep(0, step("work", time(60))),
    step("sprint", time(60)),
  ], { date: "2026-02-30", title: " " });
  const paths = WS.blockingErrors(bad).map(e => e.path);
  for (const p of ["date", "title", "steps.0.length", "steps.1.target", "steps.2.length", "steps.3.reps", "steps.4.role"]) assert.ok(paths.includes(p), p);
  assert.throws(() => WS.toIntervalsText(bad), /not valid/);
});

test("a work step with no pace is a warning, not a block", () => {
  const w = item([step("work", time(600))]);
  assert.deepStrictEqual(WS.blockingErrors(w), []);
  assert.ok(WS.validateItem(w).some(e => e.soft && e.path === "steps.0.target"));
});

test("pace parsing and new items", () => {
  assert.strictEqual(WS.parsePace("4:05"), 245);
  assert.strictEqual(WS.parsePace("4:05/km"), 245);
  assert.strictEqual(WS.parsePace("4:5"), null);
  assert.strictEqual(WS.parsePace("abc"), null);
  const n = WS.newItem("2026-12-20", "Easy");
  assert.match(n.uid, /^wb_[0-9a-f]{24}$/);
  assert.deepStrictEqual(WS.blockingErrors(n), []);
  assert.notStrictEqual(WS.newItem("2026-12-20").uid, n.uid);
});

test("compareWithDoc ignores key order (a draft read back from jsonb has its keys reordered)", () => {
  const it = { uid: "wb_0123456789", date: "2026-12-20", title: "T", steps: [
    { kind: "step", role: "warmup", length: { seconds: 600, type: "time" }, target: { type: "open" } },
    { kind: "step", role: "work", length: { meters: 2000, type: "distance" }, target: { max: 330, min: 300, type: "pace" } },
  ] };
  const doc = { steps: [{ warmup: true, duration: 600 }, { distance: 2000, pace: { start: 300, end: 330, units: "secs/km" } }] };
  assert.deepStrictEqual(WS.compareWithDoc(it, doc), []);
  const off = { steps: [{ warmup: true, duration: 600 }, { distance: 2000, pace: { start: 300, end: 340, units: "secs/km" } }] };
  assert.deepStrictEqual(WS.compareWithDoc(it, off), ["steps.1: target pace 300-330 came back as pace 300-340"]);
});

test("read-back: a recovery step that came back without the Recover type is reported", () => {
  const w = item([rep(2, step("work", time(240), pace("4:12", "4:18")), step("recovery", time(60)))]);
  const typed = { steps: [{ reps: 2, steps: [{ duration: 240, pace: { start: 252, end: 258, units: "secs/km" }, intensity: "active" }, { duration: 60, intensity: "recovery" }] }] };
  assert.deepStrictEqual(WS.compareWithDoc(w, typed), []);
  const untyped = { steps: [{ reps: 2, steps: [{ duration: 240, pace: { start: 252, end: 258, units: "secs/km" } }, { duration: 60 }] }] };
  assert.deepStrictEqual(WS.compareWithDoc(w, untyped), ["steps.0.1: step type recovery came back as plain"]);
});

test("walk: only when asked; goes out as a Recover step labelled Walk", () => {
  const WS = require("../workout-schema.js");
  const it = { uid: "wb_walktest01", date: "2026-12-21", title: "Run walk", steps: [
    { kind: "repeat", reps: 2, steps: [
      { kind: "step", role: "work", length: { type: "distance", meters: 1000 }, target: { type: "pace", min: 297, max: 303 } },
      { kind: "step", role: "walk", length: { type: "time", seconds: 60 }, target: { type: "open" } },
      { kind: "step", role: "recovery", length: { type: "time", seconds: 60 }, target: { type: "open" } },
    ] },
  ] };
  assert.deepStrictEqual(WS.validateItem(it), []);
  const text = WS.toIntervalsText(it);
  assert.match(text, /^- Walk 1m intensity=recovery$/m);
  assert.match(text, /^- 1m intensity=recovery$/m, "a plain easy part is not labelled Walk");
  assert.deepStrictEqual(WS.compareWithDoc(it, { steps: [{ reps: 2, steps: [
    { distance: 1000, pace: { start: 297, end: 303, units: "secs/km" } },
    { duration: 60, intensity: "recovery" }, { duration: 60, intensity: "recovery" },
  ] }] }), []);
});
