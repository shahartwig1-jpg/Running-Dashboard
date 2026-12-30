// Talks to Supabase's auto-generated REST API (PostgREST) with plain fetch() — no client
// library, keeping the project's zero-npm-dependency rule. Field names match the old
// dashboard.db (SQLite) columns exactly, so callers didn't need to change.
const fs = require("fs");
const path = require("path");

const URL_PATH = path.join(__dirname, "supabase-url.txt");
const KEY_PATH = path.join(__dirname, "supabase-key.txt"); // the service_role key — never commit

function loadCreds() {
  const url = process.env.SUPABASE_URL || (fs.existsSync(URL_PATH) ? fs.readFileSync(URL_PATH, "utf8").trim() : "");
  const key = process.env.SUPABASE_SERVICE_KEY || (fs.existsSync(KEY_PATH) ? fs.readFileSync(KEY_PATH, "utf8").trim() : "");
  if (!url || !key) {
    console.error("Missing Supabase credentials.");
    console.error("Paste your Project URL into supabase-url.txt and your service_role key into supabase-key.txt");
    console.error("(Supabase dashboard -> Project Settings -> API).");
    process.exit(1);
  }
  return { url: url.replace(/\/$/, ""), key };
}

async function request(method, table, { query = "", body, prefer } = {}) {
  const { url, key } = loadCreds();
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${url}/rest/v1/${table}${query}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Supabase ${method} ${table} -> HTTP ${res.status}`);
    err.status = res.status;
    err.body = text.slice(0, 500);
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

// Upsert one or many rows. `onConflict` must match a primary key / unique constraint.
async function upsert(table, rows, onConflict) {
  if (!rows.length) return;
  await request("POST", table, {
    query: `?on_conflict=${onConflict}`,
    body: rows,
    prefer: "resolution=merge-duplicates,return=minimal",
  });
}

async function upsertRunners(rows) { return upsert("runners", rows, "id"); }
async function upsertActivities(rows) {
  try {
    return await upsert("activities", rows, "activityId");
  } catch (e) {
    // supabase/run_descriptions.sql (adds the movingSeconds column) not run yet: save everything else, as before.
    if (!/movingSeconds/.test(e.body || "")) throw e;
    console.error("activities.movingSeconds column missing — run supabase/run_descriptions.sql. Saving without it.");
    return upsert("activities", rows.map(({ movingSeconds, ...rest }) => rest), "activityId");
  }
}
async function upsertSleep(rows) { return upsert("sleep", rows, "ownerId,date"); }
async function upsertPlanDays(rows) { return upsert("plan_history", rows, "ownerId,weekStart,weekday"); }

async function upsertActivityDetail(activityId, laps, streams, fetchedAt) {
  return upsert("activity_details", [{ activityId, laps, streams, fetchedAt }], "activityId");
}

// Returns { laps, streams } (already-parsed objects — jsonb, not a string) or null.
async function getActivityDetail(activityId) {
  const rows = await request("GET", "activity_details", {
    query: `?activityId=eq.${encodeURIComponent(activityId)}&select=laps,streams`,
  });
  return rows && rows.length ? rows[0] : null;
}

// What Supabase holds for each run's detail: Map activityId -> { rev, hasStreams } (runs with no row are absent).
// Reads only the stored version and whether streams exist, never the streams themselves.
async function getDetailStates(ids) {
  const out = new Map(), q = list => list.map(id => `"${String(id).replace(/"/g, "")}"`).join(",");
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const withStreams = await request("GET", "activity_details", { query: `?select=activityId,rev:streams->>rev&streams=not.is.null&activityId=in.(${encodeURIComponent(q(part))})` });
    for (const r of withStreams || []) out.set(String(r.activityId), { rev: r.rev || null, hasStreams: true });
    const without = await request("GET", "activity_details", { query: `?select=activityId&streams=is.null&activityId=in.(${encodeURIComponent(q(part))})` });
    for (const r of without || []) out.set(String(r.activityId), { rev: null, hasStreams: false });
  }
  return out;
}

// Runners the app knows (id + name), for the sync's roster (see roster.js).
async function getRunners() {
  return request("GET", "runners", { query: "?select=id,name&order=id" });
}

async function getPlanHistory() {
  return request("GET", "plan_history", {
    query: `?select=ownerId,weekStart,weekday,text&order=ownerId,weekStart,weekday`,
  });
}

// activityId list already stored for one athlete within a time window — used to spot
// runs that vanished from Intervals.icu (deleted, or reclassified as a non-run) since the
// last fetch, so fetch-data.js can remove them instead of leaving stale rows forever.
async function getActivityIds(ownerId, oldestEpoch, newestEpoch) {
  const rows = await request("GET", "activities", {
    query: `?ownerId=eq.${encodeURIComponent(ownerId)}&startTimeInSeconds=gte.${oldestEpoch}` +
      `&startTimeInSeconds=lt.${newestEpoch}&select=activityId`,
  });
  return rows.map(r => r.activityId);
}

async function deleteActivities(activityIds) {
  if (!activityIds.length) return;
  const idList = activityIds.map(id => encodeURIComponent(id)).join(",");
  await request("DELETE", "activities", { query: `?activityId=in.(${idList})` });
  await request("DELETE", "activity_details", { query: `?activityId=in.(${idList})` });
}

// Soft-hide: for runs missing from Intervals.icu's list but NOT confirmed gone (no 404 on
// direct lookup) — hides them from the dashboard without destroying the row, since that
// "missing but still exists" state has been confirmed to also happen to real, non-deleted
// runs. Rows reappearing in a later fetch get un-hidden automatically by upsertActivities
// (which always sets hidden: false), not by this function.
async function hideActivities(activityIds) {
  if (!activityIds.length) return;
  const idList = activityIds.map(id => encodeURIComponent(id)).join(",");
  await request("PATCH", "activities", { query: `?activityId=in.(${idList})`, body: { hidden: true } });
}

module.exports = {
  upsertRunners, upsertActivities, upsertSleep, upsertPlanDays,
  upsertActivityDetail, getActivityDetail, getDetailStates, getPlanHistory, getRunners,
  getActivityIds, deleteActivities, hideActivities,
};
