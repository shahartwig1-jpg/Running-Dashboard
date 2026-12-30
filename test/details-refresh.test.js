// fetch-data.js detailsToFetch: which runs' laps + streams the sync reads again from Intervals.icu.
const test = require("node:test");
const assert = require("node:assert/strict");
const { detailsToFetch } = require("../fetch-data");

const act = id => ({ activityId: id, ownerId: "i1" });
const ids = list => list.map(a => a.activityId);

test("new runs, revised runs and runs whose streams failed are read; up-to-date runs aren't", () => {
  const stored = new Map([
    ["same", { rev: "2026-12-01T10:00:00Z", hasStreams: true }],
    ["revised", { rev: "2026-12-01T10:00:00Z", hasStreams: true }],
    ["nostreams", { rev: null, hasStreams: false }],
  ]);
  const rev = { same: "2026-12-01T10:00:00Z", revised: "2026-12-03T07:30:00Z", nostreams: "2026-12-01T10:00:00Z", fresh: "2026-12-04T06:00:00Z" };
  const todo = detailsToFetch(["same", "revised", "nostreams", "fresh"].map(act), stored, id => rev[id]);
  assert.deepEqual(ids(todo), ["fresh", "revised", "nostreams"]); // new first, then revised, then retries
});

test("a missing stream is retried on every sync until it's stored", () => {
  const stored = new Map([["r1", { rev: null, hasStreams: false }]]);
  for (let sync = 0; sync < 3; sync++) assert.deepEqual(ids(detailsToFetch([act("r1")], stored, () => "2026-12-01T10:00:00Z")), ["r1"]);
  stored.set("r1", { rev: "2026-12-01T10:00:00Z", hasStreams: true });
  assert.deepEqual(ids(detailsToFetch([act("r1")], stored, () => "2026-12-01T10:00:00Z")), []);
});

test("runs stored before versions were kept are refreshed a few per sync, after everything urgent", () => {
  const legacy = Array.from({ length: 50 }, (_, k) => act(`old${k}`));
  const stored = new Map(legacy.map(a => [a.activityId, { rev: null, hasStreams: true }]));
  const todo = detailsToFetch([...legacy, act("new")], stored, () => "2026-12-01T10:00:00Z", { legacyMax: 30 });
  assert.equal(todo[0].activityId, "new");
  assert.equal(todo.length, 31);
  // No version known on Intervals.icu either: nothing to compare, nothing re-read.
  assert.deepEqual(ids(detailsToFetch(legacy, stored, () => null)), []);
});

test("a sync reads at most `max` details, so a backlog spreads over several syncs", () => {
  const many = Array.from({ length: 200 }, (_, k) => act(`n${k}`));
  assert.equal(detailsToFetch(many, new Map(), () => null, { max: 80 }).length, 80);
});
