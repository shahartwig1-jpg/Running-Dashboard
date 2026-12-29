const test = require("node:test");
const assert = require("node:assert");
const { mergeRoster, withAppRunners } = require("../roster");

// Fake ids and names only (the repo is public).
const secret = [{ id: "i100", name: "A" }, { id: "i300", name: "B", apiKey: "k" }];

test("mergeRoster: private entries keep their order and keys; new app runners follow, oldest id first", () => {
  const db = [{ id: "i300", name: "B (app)" }, { id: "i900", name: "New 2" }, { id: "i100", name: "A" }, { id: "i500", name: "New 1" }];
  assert.deepEqual(mergeRoster(secret, db), [
    { id: "i100", name: "A" }, { id: "i300", name: "B", apiKey: "k" },
    { id: "i500", name: "New 1" }, { id: "i900", name: "New 2" },
  ]);
});

test("mergeRoster: rows that aren't Intervals athlete ids are ignored; a missing name falls back to the id", () => {
  assert.deepEqual(mergeRoster([], [{ id: "0" }, { id: "demo-1", name: "x" }, { id: "i42" }, null]), [{ id: "i42", name: "i42" }]);
});

test("withAppRunners: a failed table read keeps the private roster unchanged", async () => {
  const out = await withAppRunners(secret, async () => { throw new Error("HTTP 500"); });
  assert.deepEqual(out, secret);
  assert.notStrictEqual(out, secret);
});
