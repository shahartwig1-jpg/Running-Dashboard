// supabase/groups.sql on a real Postgres (PGlite) over stand-ins for the live tables and their old
// "everyone can read" policies. Skipped unless PGlite can be loaded (see workout-sql.test.js).
// Fake runners and emails only (the repo is public).
const test = require("node:test");
const assert = require("node:assert");

const { skip, fresh, as, col } = require("./sql-fixture");

test("existing runners are in 'main'; a runner reads only their own group", { skip }, async () => {
  const db = await fresh();
  assert.deepEqual(await col(db, `select id from runners where group_id = 'main'`, "id"), ["i1", "i2"]);
  await as(db, "ann@example.com", async () => {
    assert.deepEqual(await col(db, "select id from runners", "id"), ["i1", "i2"]);
    assert.deepEqual(await col(db, `select "activityId" from activities`, "activityId"), ["a1", "a2"]);
    assert.deepEqual(await col(db, `select "activityId" from activity_details`, "activityId"), ["a1", "a2"]);
    assert.deepEqual(await col(db, `select text from plan_history`, "text"), ["Easy"]);
    assert.equal((await db.query("select * from sleep")).rows.length, 1);
    assert.deepEqual(await col(db, "select text from comments", "text"), ["nice"]);
    assert.deepEqual(await col(db, `select "activityId" from likes`, "activityId"), ["a1"]);
    assert.deepEqual(await col(db, "select description from weekly_highlights", "description"), ["old highlight"]);
    assert.deepEqual(await col(db, "select name from races", "name"), ["City 10K"]);
    assert.deepEqual(await col(db, `select "authorName" from race_rsvps`, "authorName"), ["ann"]);
    assert.deepEqual(await col(db, "select id from groups", "id"), ["main"]);
    assert.deepEqual(await col(db, "select author from author_runners()", "author"), ["ann", "ben"]);
  });
  await as(db, "cat@example.com", async () => {
    assert.deepEqual(await col(db, "select id from runners", "id"), ["i3"]);
    assert.deepEqual(await col(db, `select text from plan_history`, "text"), ["Tempo"]);
    assert.deepEqual(await col(db, "select name from races", "name"), ["City 10K", "G2 trial"]);
    assert.deepEqual(await col(db, "select description from weekly_highlights", "description"), ["g2 highlight"]);
  });
});

test("a runner can't like, comment on or add a photo to another group's run", { skip }, async () => {
  const db = await fresh();
  await as(db, "cat@example.com", async () => {
    await db.query(`insert into likes values ('a3', 'cat')`);
    for (const q of [`insert into likes values ('a1', 'cat')`,
      `insert into comments ("activityId", "authorName", text) values ('a1', 'cat', 'x')`,
      `insert into activity_photos ("activityId", url) values ('a1', 'u')`])
      await assert.rejects(db.query(q), /row-level security/);
    await db.query(`delete from likes where "activityId" = 'a1'`); // not visible: deletes nothing
  });
  assert.equal((await db.query(`select * from likes where "activityId" = 'a1'`)).rows.length, 1);
});

test("a new highlight is filed under the writer's group", { skip }, async () => {
  const db = await fresh();
  await as(db, "cat@example.com", () => db.query(`insert into weekly_highlights ("authorName", description) values ('cat', 'mine')`));
  assert.equal((await db.query(`select group_id from weekly_highlights where description = 'mine'`)).rows[0].group_id, "g2");
  await as(db, "cat@example.com", async () => {
    await assert.rejects(db.query(`insert into weekly_highlights ("authorName", description, group_id) values ('cat', 'x', 'main')`), /row-level security/);
  });
});

test("the coach reads every group", { skip }, async () => {
  const db = await fresh();
  await as(db, "coach@example.com", async () => {
    assert.deepEqual(await col(db, "select id from runners", "id"), ["i1", "i2", "i3"]);
    assert.deepEqual(await col(db, "select id from groups", "id"), ["g2", "main"]);
    assert.equal((await db.query("select * from comments")).rows.length, 2);
    assert.equal((await db.query("select * from race_rsvps")).rows.length, 2);
  });
});

test("a login with no runner link sees no runner data", { skip }, async () => {
  const db = await fresh();
  await as(db, "stranger@example.com", async () => {
    assert.equal((await db.query("select * from runners")).rows.length, 0);
    assert.equal((await db.query("select * from activities")).rows.length, 0);
  });
});
