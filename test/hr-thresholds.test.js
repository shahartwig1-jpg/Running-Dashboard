const test = require("node:test");
const assert = require("node:assert/strict");
const H = require("../hr-thresholds");

// A made-up run at 1 Hz: parts = [[seconds, heart rate (or [from, to]), speed m/s]].
function run(parts) {
  const t = [], hr = [], d = [];
  let time = 0, dist = 0;
  for (const [secs, h, v] of parts) for (let k = 0; k < secs; k++) {
    const rate = Array.isArray(h) ? h[0] + (h[1] - h[0]) * k / secs : h;
    t.push(time); hr.push(Math.round(rate)); d.push(dist); time++; dist += v;
  }
  return { streams: { timeInSeconds: t, heartrate: hr, distanceInMeters: d } };
}
const easy = hr => run([[600, [120, hr], 2.9], [3000, hr, 3.0]]);
const tempo = () => run([[900, [120, 150], 3.0], [1500, 172, 4.0], [600, 140, 2.9]]);
const drifting = () => run([[600, 135, 3.1], [4800, [140, 168], 3.2]]); // heart rate climbs at the same pace

test("LTHR is the best 20-minute average; AeT the highest steady run that held its pace-to-HR ratio", () => {
  const m = H.monthThresholds([easy(145), easy(150), tempo(), drifting()]);
  assert.equal(m.enough, true);
  assert.equal(m.runs, 4);
  assert.ok(Math.abs(m.lthr - 172) <= 1, `lthr ${m.lthr}`);
  assert.equal(m.aet, 150); // the drifting run (decoupling over 5 %) doesn't count
  assert.equal(m.aetMethod, "decoupling");
  assert.ok(m.lthrPace > 200 && m.lthrPace < 300, `lthr pace ${m.lthrPace}`);
  assert.ok(m.aetPace > m.lthrPace, "the aerobic threshold pace is slower");
});

test("fewer than 4 runs with heart rate: no numbers", () => {
  const m = H.monthThresholds([easy(145), tempo(), { streams: { timeInSeconds: [0, 1], heartrate: [], distanceInMeters: [0, 3] } }]);
  assert.deepEqual(m, { runs: 2, enough: false });
});

test("no steady long run: AeT is LTHR - 10 %, marked as an estimate", () => {
  const m = H.monthThresholds([tempo(), tempo(), drifting(), drifting()]);
  assert.equal(m.aetMethod, "estimate");
  assert.equal(m.aet, Math.round(m.lthr * 0.9));
});

test("a 20-minute average above the runner's max HR is a sensor error, not a threshold", () => {
  const spike = run([[300, 130, 3.0], [1500, 205, 3.2]]);
  const m = H.monthThresholds([easy(145), easy(148), tempo(), spike], { maxHR: 190 });
  assert.ok(m.lthr < 190);
});

test("gaps in the recording don't make a 20-minute window", () => {
  const r = run([[700, 180, 4.0]]), s = r.streams;
  s.timeInSeconds = s.timeInSeconds.map(x => (x >= 350 ? x + 900 : x)); // a 15-minute pause in the middle
  assert.equal(H.best20(s), null);
});

test("which months are completed is decided in Israel time", () => {
  assert.deepEqual(H.completedMonths(new Date("2027-01-15T10:00:00Z")), ["2026-12-01", "2026-11-01"]);
  assert.deepEqual(H.completedMonths(new Date("2026-12-31T22:30:00Z")), ["2026-12-01", "2026-11-01"]); // already 1 Jan in Israel
  assert.deepEqual(H.completedMonths(new Date("2026-03-31T21:30:00Z")), ["2026-03-01", "2026-02-01"]); // summer time: 1 Apr 00:30 there
  assert.deepEqual(H.completedMonths(new Date("2026-10-31T21:30:00Z")), ["2026-09-01", "2026-08-01"]); // winter time again: still 31 Oct (23:30) there
  assert.deepEqual(H.completedMonths(new Date("2026-10-31T22:30:00Z")), ["2026-10-01", "2026-09-01"]); // 1 Nov 00:30 there
});

test("a month's runs: stored start times are wall-clock time written as UTC, so months split at UTC midnight", () => {
  const stored = (y, m, d, h, min = 0) => Date.UTC(y, m - 1, d, h, min) / 1000; // what fetch-data.js stores for that local time
  const inMonth = (month, t) => { const [a, b] = H.monthRange(month); return t >= a && t < b; };
  for (const [month, t, yes] of [
    ["2026-10-01", stored(2026, 10, 31, 23, 0), true],  // 23:00 on Oct 31 is October (was November before the fix)
    ["2026-11-01", stored(2026, 10, 31, 23, 0), false],
    ["2026-11-01", stored(2026, 11, 30, 23, 0), true],  // 23:00 on Nov 30 is November (was excluded before the fix)
    ["2026-11-01", stored(2026, 11, 1, 0, 0), true],
    ["2026-03-01", stored(2026, 3, 31, 23, 59), true],  // a summer-time month end
    ["2026-04-01", stored(2026, 4, 1, 0, 30), true],
  ]) assert.equal(inMonth(month, t), yes, `${month} ${new Date(t * 1000).toISOString()}`);
  // The evidence date shown on the card agrees with the month the run was counted in.
  const late = { ...tempo(), start: stored(2026, 11, 30, 23, 0) };
  assert.equal(H.monthThresholds([easy(145), easy(150), late, drifting()], { maxHR: 190 }).lthrDate, "2026-11-30");
});

// An in-memory database behind the REST calls saveThresholds makes (activities, activity_details, hr_thresholds).
function fakeDb() {
  const db = { activities: [], details: {}, saved: {}, posts: 0, streamReads: 0 };
  const ok = body => ({ ok: true, text: async () => (body === undefined ? "" : JSON.stringify(body)) });
  db.fetch = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url)), q = u.split("?")[1] || "";
    const param = k => (q.split("&").find(x => x.startsWith(k + "=")) || "").slice(k.length + 1);
    if (u.includes("/hr_thresholds")) {
      if (opts.method === "POST") { for (const r of JSON.parse(opts.body)) { db.saved[`${r.ownerId}|${r.month}`] = r; db.posts++; } return ok(); }
      return ok(Object.values(db.saved).map(r => ({ ownerId: r.ownerId, month: r.month, sourceKey: r.sourceKey })));
    }
    if (u.includes("/activities?")) {
      const owner = param("ownerId").slice(3), gte = +q.match(/startTimeInSeconds=gte\.(\d+)/)[1], lt = +q.match(/startTimeInSeconds=lt\.(\d+)/)[1];
      return ok(db.activities.filter(a => a.ownerId === owner && a.startTimeInSeconds >= gte && a.startTimeInSeconds < lt));
    }
    if (u.includes("/activity_details?")) {
      const ids = param("activityId").slice(4, -1).split(",").map(x => x.replace(/"/g, ""));
      const have = ids.filter(id => db.details[id]);
      if (q.includes("rev:streams")) return ok(have.map(activityId => ({ activityId, rev: db.details[activityId].rev || null })));
      if (!q.includes("streams->")) return ok(have.map(activityId => ({ activityId })));
      db.streamReads += have.length;
      return ok(have.map(id => { const s = db.details[id]; return { activityId: id, t: s.timeInSeconds, hr: s.heartrate, d: s.distanceInMeters }; }));
    }
    throw new Error("unexpected " + u);
  };
  db.add = (ownerId, id, day, r, type = "Run") => {
    db.activities.push({ ownerId, activityId: id, activityType: type, startTimeInSeconds: Date.UTC(2026, 10, day, 7) / 1000 });
    if (r) db.details[id] = r.streams;
  };
  return db;
}
async function sync(db, opts = {}) {
  process.env.SUPABASE_URL = "https://db.example"; process.env.SUPABASE_SERVICE_KEY = "test-key";
  const real = global.fetch; global.fetch = db.fetch;
  const before = db.posts;
  try { await H.saveThresholds(["i1"], { now: new Date("2027-01-15T10:00:00Z"), ...opts }); } finally { global.fetch = real; }
  return db.posts - before; // months written by this sync
}
const nov = db => db.saved["i1|2026-11-01"];

test("sync step: computes the completed months, then leaves them alone while nothing they depend on changed", async () => {
  const db = fakeDb();
  [easy(145), easy(150), tempo(), drifting()].forEach((r, k) => db.add("i1", `a${k}`, 3 + k * 5, r));
  assert.equal(await sync(db, { maxHrOf: () => 190 }), 2); // November, and December (no runs: not enough)
  assert.equal(nov(db).runs, 4); assert.equal(nov(db).aet, 150); assert.equal(nov(db).lthrConfidence, "ok");
  assert.equal(db.saved["i1|2026-12-01"].runs, 0);
  const reads = db.streamReads;
  assert.equal(await sync(db, { maxHrOf: () => 190 }), 0, "nothing changed: no recalculation");
  assert.equal(db.streamReads, reads, "and no streams re-read");
});

test("sync step: a stream that arrives late is counted, even with the same number of runs", async () => {
  const db = fakeDb();
  [easy(145), easy(150), drifting()].forEach((r, k) => db.add("i1", `a${k}`, 3 + k * 5, r));
  db.add("i1", "late", 25, null); // the run is there, its stream not yet
  await sync(db, { maxHrOf: () => 190 });
  assert.equal(nov(db).lthr, null, "3 runs with streams: not enough yet");
  assert.equal(nov(db).activityCount, 4);
  db.details.late = tempo().streams;
  assert.equal(await sync(db, { maxHrOf: () => 190 }), 1);
  assert.equal(nov(db).runs, 4); assert.ok(Math.abs(nov(db).lthr - 172) <= 1);
});

test("sync step: a replaced run, a new max HR or a new formula version means computing again", async () => {
  const db = fakeDb();
  [easy(145), easy(150), tempo(), drifting()].forEach((r, k) => db.add("i1", `a${k}`, 3 + k * 5, r));
  await sync(db, { maxHrOf: () => 190 });
  // Same count, different run: the tempo run was deleted and an easy one uploaded.
  db.activities = db.activities.filter(a => a.activityId !== "a2"); db.add("i1", "b2", 13, easy(140));
  assert.equal(await sync(db, { maxHrOf: () => 190 }), 1);
  assert.equal(nov(db).lthrConfidence, "low", "no hard effort left in the month");
  assert.equal(await sync(db, { maxHrOf: () => 160 }), 2, "max HR changed: both months");
  assert.equal(nov(db).lthrConfidence, "ok");
  nov(db).sourceKey = nov(db).sourceKey.replace(/^v\d+/, "v1"); // a row saved by an older formula
  assert.equal(await sync(db, { maxHrOf: () => 160 }), 1, "formula version changed");
});

test("sync step: the same run with revised streams (re-analysed or edited) is computed again", async () => {
  const db = fakeDb();
  [easy(145), easy(150), tempo(), drifting()].forEach((r, k) => db.add("i1", `a${k}`, 3 + k * 5, r));
  db.details.a2.rev = "2026-11-14T08:00:00Z";
  await sync(db, { maxHrOf: () => 190 });
  const before = nov(db).lthr;
  db.details.a2 = { ...run([[600, [120, 150], 3.0], [1500, 178, 4.1], [600, 140, 2.9]]).streams, rev: "2026-12-02T09:00:00Z" }; // same id, new version
  assert.equal(await sync(db, { maxHrOf: () => 190 }), 1);
  assert.ok(nov(db).lthr > before, `${before} -> ${nov(db).lthr}`);
});

test("sync step: rides, swims and gym sessions never touch a running threshold", async () => {
  const db = fakeDb(), alone = fakeDb();
  for (const d of [db, alone]) [easy(145), easy(150), tempo(), drifting()].forEach((r, k) => d.add("i1", `a${k}`, 3 + k * 5, r));
  db.add("i1", "ride", 22, run([[600, 120, 8], [3000, 185, 11]]), "Ride"); // high heart rate, high speed
  db.add("i1", "gym", 23, run([[2400, 178, 0]]), "WeightTraining");
  await sync(db, { maxHrOf: () => 190 }); await sync(alone, { maxHrOf: () => 190 });
  for (const k of ["runs", "activityCount", "lthr", "lthrPace", "aet", "aetPace"]) assert.equal(nov(db)[k], nov(alone)[k], k);
  assert.ok(!nov(db).sourceKey.includes("ride") && !nov(db).sourceKey.includes("gym"));
});

test("steady runs need clean data: no recording gap, no large drift either way, time and distance moving forward", () => {
  const steady = run([[600, [120, 148], 3.0], [3000, 148, 3.0]]);
  assert.equal(H.decoupling(steady.streams).steady, true);
  // A 120-second hole in the middle of the recording.
  const holed = JSON.parse(JSON.stringify(steady.streams));
  for (const k of ["timeInSeconds", "heartrate", "distanceInMeters"]) holed[k].splice(2000, 120);
  assert.equal(H.decoupling(holed), null);
  // Heart rate falling at the same pace (negative drift) is as suspect as rising.
  const falling = run([[600, 150, 3.0], [3000, [165, 140], 3.0]]);
  assert.ok(H.decoupling(falling.streams).pct < -5, `drift ${H.decoupling(falling.streams).pct}`);
  assert.equal(H.monthThresholds([easy(145), easy(150), tempo(), falling], { maxHR: 190 }).aet, 150, "the falling run isn't the aerobic threshold");
  // Time going backwards, or distance shrinking: unusable.
  const back = JSON.parse(JSON.stringify(steady.streams)); back.timeInSeconds[1500] = 10;
  assert.equal(H.decoupling(back), null);
  const shrink = JSON.parse(JSON.stringify(steady.streams)); shrink.distanceInMeters[1500] -= 50;
  assert.equal(H.decoupling(shrink), null);
});

test("the aerobic value is no surer than the anaerobic one it leans on", () => {
  assert.equal(H.monthThresholds([easy(145), easy(150), tempo(), drifting()], { maxHR: 190 }).aetConfidence, "ok");
  assert.equal(H.monthThresholds([easy(145), easy(150), tempo(), drifting()]).aetConfidence, "low"); // no max HR
  assert.equal(H.monthThresholds([tempo(), tempo(), tempo(), drifting()], { maxHR: 190 }).aetConfidence, "low"); // an estimate
});

const at = (r, start) => ({ ...r, start });
test("evidence: the dates of the runs each value came from", () => {
  const day = d => Date.UTC(2026, 10, d, 6) / 1000;
  const m = H.monthThresholds([at(easy(145), day(3)), at(easy(150), day(9)), at(tempo(), day(12)), at(drifting(), day(20))], { maxHR: 190 });
  assert.equal(m.lthrDate, "2026-11-12");
  assert.equal(m.aetDate, "2026-11-09");
});

test("no max HR known: nothing is assumed, the value stands but is low confidence", () => {
  const m = H.monthThresholds([easy(145), easy(150), tempo(), drifting()]);
  assert.equal(m.lthrConfidence, "low");
  assert.equal(m.lthrReason, "no_max_hr");
  const spike = run([[600, 120, 3.0], [1500, 215, 3.0]]); // above any real max: only a known max HR rules it out
  assert.ok(H.monthThresholds([easy(145), easy(150), tempo(), spike]).lthr > 200);
  assert.equal(Math.abs(H.monthThresholds([easy(145), easy(150), tempo(), spike], { maxHR: 195 }).lthr - 172) <= 1, true);
});

test("a month without a hard effort is low confidence, not a lower threshold", () => {
  const ok = H.monthThresholds([easy(145), easy(150), tempo(), drifting()], { maxHR: 190 }); // 172 = 91 % of 190
  assert.equal(ok.lthrConfidence, "ok");
  assert.equal(ok.lthrReason, null);
  const soft = H.monthThresholds([easy(140), easy(145), easy(148), easy(150)], { maxHR: 190 }); // best 150 = 79 %
  assert.equal(soft.lthrConfidence, "low");
  assert.equal(soft.lthrReason, "low_effort");
});

test("pace: the speed-vs-HR line is read only inside the heart-rate range actually run", () => {
  const segs = Array.from({ length: 14 }, (_, k) => ({ hr: 130 + k * 2, speed: 2.6 + k * 0.05, run: k % 4 })); // 130-156 bpm, 4 runs
  assert.equal(H.fitSpeed(segs.map(g => ({ ...g, run: 0 }))), null, "all stretches from one run");
  const line = H.fitSpeed(segs);
  assert.ok(line(140) > 2.6);
  assert.equal(line(172), null, "172 bpm is outside 130-156: no extrapolation");
  assert.equal(H.fitSpeed(segs.slice(0, 11)), null, "under 12 stretches");
  assert.equal(H.fitSpeed(segs.map((g, k) => ({ ...g, hr: 140 + (k % 5) }))), null, "heart rates within 15 bpm");
  assert.equal(H.fitSpeed(segs.map((g, k) => ({ ...g, speed: 3 + (k % 2 ? 0.4 : -0.4) }))), null, "poor fit (R² under 0.3)");
  // In a month, a threshold above the steady range takes the pace actually run in that window.
  // Intervals: 60 s at 4.5 m/s, 60 s at 3.0 m/s, heart rate 175 throughout; no stretch of it is steady.
  const reps = run([[600, [120, 150], 3.0], ...Array.from({ length: 24 }, (_, k) => [60, 175, k % 2 ? 3.0 : 4.5]), [600, 140, 2.9]]);
  const month = [run([[600, [120, 130], 2.7], [3000, 130, 2.7]]), run([[600, [120, 138], 2.8], [3000, 138, 2.85]]),
    run([[600, [120, 146], 2.9], [3000, 146, 3.0]]), run([[600, [120, 154], 3.0], [3000, 154, 3.15]]), reps];
  const m = H.monthThresholds(month, { maxHR: 190 });
  assert.ok(Math.abs(m.lthr - 175) <= 1, `lthr ${m.lthr}`);
  assert.equal(m.lthrPaceMethod, "observed", "175 bpm is above every steady stretch: the window's own pace");
  assert.ok(Math.abs(m.lthrPace - 267) <= 3, `observed pace ${m.lthrPace}`); // 3.75 m/s average over the reps
});

test("a steady run near the anaerobic value (a race at even pace) is not the aerobic threshold", () => {
  const race = run([[600, [130, 176], 3.9], [3000, 176, 4.0]]); // 176 = 94 % of a 187 anaerobic value, drift ~0
  const month = [easy(145), easy(150), run([[600, [120, 150], 3.0], [1500, 187, 4.3], [600, 140, 2.9]]), race];
  const m = H.monthThresholds(month, { maxHR: 195 });
  assert.equal(m.aet, 150);
});
