// inbox-processor Edge Function: request handling with fakes (no network, no database).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const IC = require("../inbox-core.js");

const DIR = path.join(__dirname, "../supabase/functions/inbox-processor");
const KEY = "k".repeat(40);
const ID = "11111111-1111-4111-8111-111111111111", TOKEN = "22222222-2222-4222-8222-222222222222";
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/inbox/processor-output.json"), "utf8"));

let core;
test.before(async () => { core = await import(path.join(DIR, "processor-core.mjs")); });

function fakes(over = {}) {
  const calls = [];
  const row = { id: ID, kind: "text", body_text: "8x400", requested_date: "2026-12-21", claim_token: TOKEN, done_token: null, object_path: null, ...over.row };
  return {
    calls,
    deps: {
      key: KEY,
      rpc: async (name, args) => {
        calls.push([name, args]);
        if (name === "inbox_claim") return over.empty ? [] : [row];
        if (name === "inbox_submit") { if (over.lost) throw new Error("claim lost"); return [{ status: args.p_status }]; }
        return null;
      },
      getRow: async () => row,
      signUrl: async p => { if (over.signFails) throw new Error("x"); return `https://example.test/sign/${p}?token=t`; },
      checkResult: (r, res) => IC.checkResult(r, res),
    },
  };
}
const post = (body, key = KEY) => ({ method: "POST", headerKey: key, body });

test("copies in the function folder match the repo-root files", () => {
  for (const f of ["workout-schema.js", "inbox-core.js"]) {
    assert.strictEqual(fs.readFileSync(path.join(DIR, f), "utf8"), fs.readFileSync(path.join(__dirname, "..", f), "utf8"), f);
  }
});

test("no key set, a wrong key or a short key: refused", async () => {
  const f = fakes();
  assert.strictEqual((await core.handle({ ...f.deps, key: "" }, post({ action: "claim" }, ""))).status, 503);
  assert.strictEqual((await core.handle({ ...f.deps, key: "short" }, post({ action: "claim" }, "short"))).status, 503);
  assert.strictEqual((await core.handle(f.deps, post({ action: "claim" }, "x".repeat(40)))).status, 401);
  assert.strictEqual((await core.handle(f.deps, post({ action: "claim" }, null))).status, 401);
  assert.strictEqual(f.calls.length, 0);
});

test("claim: text request comes back without the athlete id; empty inbox gives null", async () => {
  const f = fakes();
  const r = await core.handle(f.deps, post({ action: "claim" }));
  assert.deepStrictEqual(r.body.request, { id: ID, claim_token: TOKEN, kind: "text", requested_date: "2026-12-21", text: "8x400" });
  assert.strictEqual((await core.handle(fakes({ empty: true }).deps, post({ action: "claim" }))).body.request, null);
});

test("claim: photo gets a 5-minute link; if the link fails the request is handed back", async () => {
  const f = fakes({ row: { kind: "photo", body_text: null, object_path: "r1/a.jpg" } });
  const r = await core.handle(f.deps, post({ action: "claim" }));
  assert.match(r.body.request.file_url, /r1\/a\.jpg/);
  const g = fakes({ signFails: true, row: { kind: "pdf", body_text: null, object_path: "r1/a.pdf" } });
  assert.strictEqual((await core.handle(g.deps, post({ action: "claim" }))).status, 502);
  assert.deepStrictEqual(g.calls.at(-1), ["inbox_release", { p_id: ID, p_token: TOKEN }]);
});

test("submit: a valid draft is stored as ready; a draft with a question as needs_answer", async () => {
  const photo = fixtures.photo;
  const f = fakes({ row: { requested_date: photo.item?.date ?? "2026-12-21" } });
  const r = await core.handle(f.deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: photo }));
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const pdf = fixtures.pdf;
  const g = fakes({ row: { requested_date: pdf.item?.date ?? "2026-12-21" } });
  const r2 = await core.handle(g.deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: pdf }));
  assert.strictEqual(r2.body.status, "needs_answer");
});

test("submit: an invalid draft is rejected and nothing is stored", async () => {
  const f = fakes();
  const r = await core.handle(f.deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: { item: { date: "2026-12-21", steps: [] } } }));
  assert.strictEqual(r.status, 422);
  assert.ok(!f.calls.some(c => c[0] === "inbox_submit"));
});

test("submit: wrong token or a lost claim gives 409; decline needs a note", async () => {
  const f = fakes();
  assert.strictEqual((await core.handle(f.deps, post({ action: "submit", id: ID, claim_token: "33333333-3333-4333-8333-333333333333", result: { declined: true, note: "x" } }))).status, 409);
  assert.strictEqual((await core.handle(f.deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: { declined: true } }))).status, 422);
  assert.strictEqual((await core.handle(f.deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: { declined: true, note: "Not a workout" } }))).body.status, "declined");
  assert.strictEqual((await core.handle(fakes({ lost: true }).deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: { declined: true, note: "x" } }))).status, 409);
});

test("release and bad input", async () => {
  const f = fakes();
  assert.strictEqual((await core.handle(f.deps, post({ action: "release", id: ID, claim_token: TOKEN }))).status, 200);
  assert.strictEqual((await core.handle(f.deps, post({ action: "release", id: "x", claim_token: TOKEN }))).status, 400);
  assert.strictEqual((await core.handle(f.deps, post({ action: "send" , id: ID, claim_token: TOKEN }))).status, 400);
  assert.strictEqual((await core.handle(f.deps, { method: "GET", headerKey: KEY, body: null })).status, 405);
});

test("the function never talks to Intervals.icu", () => {
  for (const f of ["index.ts", "processor-core.mjs"]) assert.doesNotMatch(fs.readFileSync(path.join(DIR, f), "utf8"), /https?:\/\/[^"'\s]*intervals\.icu/i, f);
});

test("submit: a stored draft tells the coach (by id only); a decline or a failed push doesn't change the answer", async () => {
  const photo = fixtures.photo;
  const pinged = [];
  const f = fakes({ row: { requested_date: photo.item?.date ?? "2026-12-21" } });
  f.deps.notify = async id => { pinged.push(id); };
  assert.strictEqual((await core.handle(f.deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: photo }))).status, 200);
  assert.deepStrictEqual(pinged, [ID]);
  const g = fakes();
  g.deps.notify = async id => { pinged.push(id); };
  await core.handle(g.deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: { declined: true, note: "Not a workout" } }));
  assert.deepStrictEqual(pinged, [ID]);
  const h = fakes({ row: { requested_date: photo.item?.date ?? "2026-12-21" } });
  h.deps.notify = async () => { throw new Error("push down"); };
  assert.strictEqual((await core.handle(h.deps, post({ action: "submit", id: ID, claim_token: TOKEN, result: photo }))).status, 200);
});
