const test = require("node:test");
const assert = require("node:assert");
const { kmSplits, alphaBounds, templatesFor } = require("../stickers");

test("kmSplits: interpolates the time at each full km", () => {
  // 4.5 km at a steady 5:00/km, sampled every 250 m: four full km of 300 s, the last half km is not a split.
  const d = [], t = []; for (let m = 0; m <= 4500; m += 250) { d.push(m); t.push(m * 0.3); }
  assert.deepStrictEqual(kmSplits({ distanceInMeters: d, timeInSeconds: t }), [300, 300, 300, 300]);
});
test("kmSplits: uneven samples and a faster second km", () => {
  const s = kmSplits({ distanceInMeters: [0, 700, 1300, 2000], timeInSeconds: [0, 210, 375, 550] });
  assert.strictEqual(s.length, 2); assert.ok(Math.abs(s[0] - 293) <= 1 && Math.abs(s[1] - 257) <= 1, String(s));
});
test("kmSplits: missing, mismatched or broken streams give no splits (so the layout is hidden)", () => {
  assert.deepStrictEqual(kmSplits(null), []);
  assert.deepStrictEqual(kmSplits({ distanceInMeters: [0, 1000], timeInSeconds: [0] }), []);
  assert.deepStrictEqual(kmSplits({ distanceInMeters: [0, 1000, 2000], timeInSeconds: [0, 20, 40] }), []); // 20 s/km isn't running
});
test("kmSplits: points going backwards are skipped, not turned into splits", () => {
  const s = kmSplits({ distanceInMeters: [0, 600, 500, 1200, 2100], timeInSeconds: [0, 180, 170, 360, 630] });
  assert.strictEqual(s.length, 2); assert.ok(s.every(x => x > 250 && x < 350), String(s));
});
test("alphaBounds: finds the drawn area, null when empty", () => {
  const w = 10, h = 6, data = new Uint8ClampedArray(w * h * 4);
  assert.strictEqual(alphaBounds(data, w, h), null);
  for (const [x, y] of [[2, 1], [7, 4]]) data[(y * w + x) * 4 + 3] = 255;
  assert.deepStrictEqual(alphaBounds(data, w, h), { x: 2, y: 1, w: 6, h: 4 });
});
test("templatesFor: splits only with 2+ km of splits; distance layouts only with a distance", () => {
  const dist = [{ key: "distance" }, { key: "pace" }, { key: "time" }];
  assert.deepStrictEqual(templatesFor({ metrics: dist, splits: [300, 290] }).map(t => t.id), ["strip", "hero", "grid", "splits", "badge"]);
  assert.deepStrictEqual(templatesFor({ metrics: dist, splits: [300] }).map(t => t.id), ["strip", "hero", "grid", "badge"]);
  assert.deepStrictEqual(templatesFor({ metrics: [{ key: "time" }], splits: [] }).map(t => t.id), ["strip", "grid"]);
});
