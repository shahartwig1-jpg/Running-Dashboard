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

test("the two completed months, in Israel time", () => {
  assert.deepEqual(H.completedMonths(new Date("2027-01-15T10:00:00Z")), ["2026-12-01", "2026-11-01"]);
  assert.deepEqual(H.completedMonths(new Date("2026-12-31T22:30:00Z")), ["2026-12-01", "2026-11-01"]); // already 1 Jan in Israel
  assert.deepEqual(H.completedMonths(new Date("2026-03-10T10:00:00Z")), ["2026-02-01", "2026-01-01"]);
  const [a, b] = H.monthRange("2026-12-01");
  assert.equal(new Date(a * 1000).toISOString(), "2026-11-30T22:00:00.000Z");
  assert.equal(new Date(b * 1000).toISOString(), "2026-12-31T22:00:00.000Z");
  assert.equal(new Date(H.monthRange("2026-07-01")[0] * 1000).toISOString(), "2026-06-30T21:00:00.000Z"); // summer time
});

test("sync step: computes each runner's two months, saves them, and leaves settled months alone", async () => {
  process.env.SUPABASE_URL = "https://db.example"; process.env.SUPABASE_SERVICE_KEY = "test-key";
  const realFetch = global.fetch, posted = [];
  const runs = [easy(145), easy(150), tempo(), drifting()].map(r => ({ t: r.streams.timeInSeconds, hr: r.streams.heartrate, d: r.streams.distanceInMeters }));
  const settledAt = "2027-01-20T00:00:00Z";
  global.fetch = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url)), ok = body => ({ ok: true, text: async () => (body === undefined ? "" : JSON.stringify(body)) });
    if (opts.method === "POST") { posted.push(...JSON.parse(opts.body)); return ok(); }
    if (u.includes("/hr_thresholds?")) return ok([{ ownerId: "i2", month: "2026-11-01", activityCount: 4, updatedAt: settledAt }]);
    if (u.includes("/activities?")) return ok([1, 2, 3, 4].map(n => ({ activityId: `a${n}` })));
    if (u.includes("/activity_details?")) return ok(runs);
    throw new Error("unexpected " + u);
  };
  try {
    await H.saveThresholds(["i1", "i2"], { now: new Date("2027-01-15T10:00:00Z") });
  } finally { global.fetch = realFetch; }
  assert.deepEqual(posted.map(r => `${r.ownerId} ${r.month}`).sort(), ["i1 2026-11-01", "i1 2026-12-01", "i2 2026-12-01"]);
  const row = posted.find(r => r.ownerId === "i1" && r.month === "2026-12-01");
  assert.equal(row.runs, 4); assert.equal(row.activityCount, 4); assert.equal(row.aet, 150); assert.equal(row.aetMethod, "decoupling");
});
