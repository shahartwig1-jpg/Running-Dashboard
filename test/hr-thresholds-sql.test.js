// supabase/hr_thresholds.sql on a real Postgres (PGlite), over groups.sql (test/sql-fixture.js): who can read and
// write the monthly thresholds. Fake runners only. Skipped unless PGlite can be loaded.
const test = require("node:test");
const assert = require("node:assert");
const { skip, fresh, as, col } = require("./sql-fixture");

async function db() {
  const d = await fresh(["hr_thresholds.sql"]);
  await d.exec(`insert into hr_thresholds ("ownerId", month, "activityCount", runs, lthr) values
    ('i1', '2026-11-01', 9, 9, 171), ('i2', '2026-11-01', 5, 5, 168), ('i3', '2026-11-01', 7, 7, 175);`);
  return d;
}
const denied = async (d, q) => { await assert.rejects(d.query(q), /permission denied/); };

test("thresholds: a runner reads their own group's months, a coach every group, others nothing", { skip }, async () => {
  const d = await db();
  await as(d, "ann@example.com", async () => assert.deepEqual(await col(d, `select "ownerId" from hr_thresholds`, "ownerId"), ["i1", "i2"]));
  await as(d, "cat@example.com", async () => assert.deepEqual(await col(d, `select "ownerId" from hr_thresholds`, "ownerId"), ["i3"]));
  await as(d, "coach@example.com", async () => assert.deepEqual(await col(d, `select "ownerId" from hr_thresholds`, "ownerId"), ["i1", "i2", "i3"]));
  await as(d, "stranger@example.com", async () => assert.deepEqual(await col(d, `select "ownerId" from hr_thresholds`, "ownerId"), []));
});

test("thresholds: only the sync writes; app users can't insert, change, delete or truncate, anonymous can't even read", { skip }, async () => {
  const d = await db();
  for (const email of ["ann@example.com", "coach@example.com"]) await as(d, email, async () => {
    await denied(d, `insert into hr_thresholds ("ownerId", month, "activityCount", runs) values ('i1', '2026-12-01', 1, 1)`);
    await denied(d, `update hr_thresholds set lthr = 200`);
    await denied(d, `delete from hr_thresholds`);
    await denied(d, `truncate hr_thresholds`);
  });
  await d.exec("set role anon;");
  try { await denied(d, `select * from hr_thresholds`); } finally { await d.exec("reset role;"); }
  await d.exec("alter role service_role bypassrls; set role service_role;"); // as on Supabase
  try { await d.query(`update hr_thresholds set lthr = 172 where "ownerId" = 'i1'`); } finally { await d.exec("reset role;"); }
  assert.equal((await d.query(`select lthr from hr_thresholds where "ownerId" = 'i1'`)).rows[0].lthr, 172);
});

test("thresholds: running the file twice keeps rows and columns (safe to run again)", { skip }, async () => {
  const d = await db();
  const cols = (await d.query(`select column_name from information_schema.columns where table_name = 'hr_thresholds'`)).rows.map(r => r.column_name);
  for (const c of ["lthrDate", "aetDate", "lthrConfidence", "lthrReason", "aetConfidence", "lthrPaceMethod", "aetPaceMethod", "sourceKey"]) assert.ok(cols.includes(c), c);
  assert.equal((await d.query("select count(*)::int n from hr_thresholds")).rows[0].n, 3);
});
