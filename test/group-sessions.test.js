// Group-run detection from index.html (groupSessions), run in a sandbox with fake runners and fake GPS.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
const from = html.indexOf("const GROUP_RACE_START_WINDOW_S");
const to = html.indexOf("  return sessions;\n}", from) + "  return sessions;\n}".length;
const code = html.slice(from, to);

function detect(acts, sigs, races = []) {
  const ctx = {
    ACTIVITIES: acts, RACES: races, Math, Set, Map, Object, String, Number,
    PD: { activityYMD: t => new Date(t * 1000).toISOString().slice(0, 10) },
    movingSec: a => a.durationInSeconds, km: a => a.distanceInMeters / 1000,
  };
  vm.createContext(ctx);
  vm.runInContext(code + "\nROUTE_SIGS = SIGS; var OUT = groupSessions();", Object.assign(ctx, { SIGS: sigs }));
  return ctx.OUT;
}

// Fake places: a meeting point, a loop from it, and a different town ~10 km away.
const P = [10.0, 20.0];
const loop = (dLat, dLng) => Array.from({ length: 12 }, (_, i) => [P[0] + dLat * Math.sin(i / 11 * Math.PI), P[1] + dLng * Math.sin(i / 11 * Math.PI)]);
const T0 = Date.UTC(2026, 0, 6, 5, 30) / 1000;
const run = (id, owner, startOff, m, s) => ({ activityId: id, ownerId: owner, startTimeInSeconds: T0 + startOff, distanceInMeters: m, durationInSeconds: s });

test("same start place and time: one group whatever the distance (shorter warm-up/cool-down)", () => {
  const acts = [
    run("a1", "r1", 0, 21000, 5700), run("a2", "r2", 1, 20550, 5690), run("a3", "r3", 2, 17830, 4770),
    run("a4", "r4", 3, 17700, 4760), run("a5", "r5", 5, 20200, 5600),
    run("a6", "r6", 90 * 60, 21200, 5800), // later solo run elsewhere
  ];
  const sigs = {
    a1: loop(0.010, 0.004), a2: loop(0.010, 0.0045), a5: loop(0.0098, 0.004),
    a3: loop(0.003, -0.006), a4: loop(0.0032, -0.006), // a different warm-up loop, same start
    a6: loop(0.01, 0.01).map(([la, ln]) => [la - 0.09, ln - 0.04]),
  };
  const s = detect(acts, sigs);
  assert.equal(s.length, 1);
  assert.equal(s[0].blocks.length, 1);
  assert.deepEqual([...s[0].runnerIds].sort(), ["r1", "r2", "r3", "r4", "r5"]);
});

test("same time but a different start place and distance: not merged", () => {
  const far = loop(0.01, 0.004).map(([la, ln]) => [la + 0.05, ln]);
  const acts = [run("b1", "r1", 0, 20000, 5600), run("b2", "r2", 1, 20100, 5600), run("b3", "r3", 2, 19900, 5600), run("b4", "r4", 3, 12000, 3600)];
  const s = detect(acts, { b1: loop(0.01, 0.004), b2: loop(0.01, 0.004), b3: loop(0.01, 0.004), b4: far });
  assert.equal(s.length, 1);
  assert.deepEqual([...s[0].runnerIds].sort(), ["r1", "r2", "r3"]);
});

test("without GPS the old rule stands: distance must be within 8%", () => {
  const acts = [run("c1", "r1", 0, 20000, 5600), run("c2", "r2", 1, 20100, 5600), run("c3", "r3", 2, 19900, 5600), run("c4", "r4", 3, 15000, 4500)];
  const s = detect(acts, {});
  assert.deepEqual([...s[0].runnerIds].sort(), ["r1", "r2", "r3"]);
});

test("race day: same start place does not merge different distances (e.g. 10K and half)", () => {
  const acts = [run("d1", "r1", 0, 21100, 5400), run("d2", "r2", 60, 21150, 5500), run("d3", "r3", 120, 21090, 5600), run("d4", "r4", 30, 10000, 2500)];
  const sig = loop(0.01, 0.004);
  const s = detect(acts, { d1: sig, d2: sig, d3: sig, d4: sig }, [{ date: "2026-01-06" }]);
  assert.deepEqual([...s[0].runnerIds].sort(), ["r1", "r2", "r3"]);
});
