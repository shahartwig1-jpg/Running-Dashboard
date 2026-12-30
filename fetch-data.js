/*
 * Pulls activities from the Intervals.icu API and writes data.json for the dashboard.
 *
 *   node fetch-data.js discover   inspect what this API key can reach, and dump one
 *                                 raw activity so the field mapping can be verified
 *   node fetch-data.js            fetch everyone in config.json -> data.json
 *
 * Credentials live in config.json, which is never committed.
 */

const fs = require("fs");
const path = require("path");
const { routeFields } = require("./route");
const supa = require("./supabase");

const BASE = "https://intervals.icu/api/v1";
const CONFIG_PATH = path.join(__dirname, "config.json");
const KEY_PATH = path.join(__dirname, "key.txt"); // holds only the key, so there is no syntax to break
const OUT_PATH = path.join(__dirname, "data.json");
const DAYS_BACK = 100; // two whole completed months (the heart-rate thresholds) plus the current one
const DETAIL_DIR = path.join(__dirname, "details"); // per-activity laps + streams, one file each
const STREAM_TYPES = "time,heartrate,distance,altitude,velocity_smooth,latlng";
const SYNC_SECRET_PATH = path.join(__dirname, "sync-secret.txt"); // never committed — shared with the notify-push Edge Function
const PUSH_FUNCTION = "rapid-task"; // the deployed notify-push function — Supabase auto-named it; see index.html's PUSH_FUNCTION comment

function loadConfig() {
  // In CI (GitHub Actions) there is no config.json/key.txt on disk — the roster and
  // key come from repo secrets as env vars instead. Local runs are unaffected.
  let cfg;
  if (process.env.ATHLETES_JSON) {
    try {
      cfg = { athletes: JSON.parse(process.env.ATHLETES_JSON) };
    } catch (e) {
      console.error("ATHLETES_JSON env var is not valid JSON — " + e.message);
      process.exit(1);
    }
  } else {
    if (!fs.existsSync(CONFIG_PATH)) {
      console.error("Missing config.json. Copy config.example.json to config.json and fill it in.");
      process.exit(1);
    }
    try {
      cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    } catch (e) {
      // Hand-edited file: report the shape problem, never echo the contents.
      console.error("config.json is not valid JSON — " + e.message);
      console.error('Most likely a missing quote. The key line must look exactly like:  "apiKey": "your-key-here",');
      process.exit(1);
    }
  }

  if (process.env.INTERVALS_API_KEY) {
    cfg.apiKey = process.env.INTERVALS_API_KEY;
  } else if (fs.existsSync(KEY_PATH)) {
    // key.txt wins over config.json if present — it is the paste target, config.json only holds the roster.
    const fromFile = fs.readFileSync(KEY_PATH, "utf8").trim();
    if (fromFile) cfg.apiKey = fromFile;
  }
  if (!cfg.apiKey || cfg.apiKey.startsWith("PASTE")) {
    console.error("No API key yet. Paste it into key.txt (the file should contain the key and nothing else),");
    console.error("then save. Get it at intervals.icu > Settings > Developer Settings > API Key.");
    process.exit(1);
  }
  return cfg;
}

function authHeader(apiKey) {
  return "Basic " + Buffer.from("API_KEY:" + apiKey).toString("base64");
}

async function call(apiKey, endpoint) {
  const res = await fetch(BASE + endpoint, { headers: { Authorization: authHeader(apiKey) } });
  const body = await res.text();
  if (!res.ok) {
    // The message goes to the public CI log: athlete and activity ids are masked out of the path.
    const err = new Error(`HTTP ${res.status} on ${endpoint.split("?")[0].replace(/\/(athlete|activity)\/[^/]+/g, "/$1/…")}`);
    err.status = res.status;
    err.body = body.slice(0, 300);
    throw err;
  }
  return JSON.parse(body);
}

const isoDaysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);

/* Intervals.icu largely mirrors the Strava activity schema, but field presence
   varies by source device. Each getter falls through the plausible names so a
   missing one degrades to null instead of breaking the dashboard. */
const pick = (o, ...keys) => { for (const k of keys) if (o[k] != null) return o[k]; return null; };

function normalize(a, athleteId) {
  const distance = pick(a, "distance", "icu_distance");
  // The watch's timer time (what Garmin shows as "Time"), not moving_time, which drops stopped moments.
  const moving = pick(a, "icu_recording_time", "moving_time", "icu_moving_time", "elapsed_time");
  // Time actually spent moving (no standing at lights): what Garmin's "Avg Moving Pace" and Strava's pace use.
  // The dashboard works out every pace from this; "Time" stays the timer time above.
  const movingOnly = pick(a, "moving_time", "icu_moving_time");
  return {
    activityId: a.id,
    ownerId: athleteId,
    activityName: pick(a, "name") || "ריצה",
    activityType: pick(a, "type", "sport") || "Run",
    startTimeInSeconds: Math.floor(new Date(pick(a, "start_date_local", "start_date")).getTime() / 1000),
    distanceInMeters: distance != null ? Math.round(distance) : null,
    durationInSeconds: moving != null ? Math.round(moving) : null,
    movingSeconds: movingOnly != null ? Math.round(movingOnly) : null,
    averageHeartRateInBeatsPerMinute: pick(a, "average_heartrate", "icu_average_heartrate"),
    deviceName: pick(a, "device_name", "deviceName") || "",
  };
}

const isRun = a => /run/i.test(a.activityType || "");
// Besides runs, the feed shows rides (outdoor and indoor), swims and strength sessions. Everything that adds up
// running numbers (weekly km, records, group sessions, the "finished a run" push) still looks at runs only.
const isOtherSport = a => /ride|cycl|bike|swim|weight|strength/i.test(a.activityType || "");
// Runs and swims need a distance; a ride on a trainer usually has one too; strength never does.
const keepActivity = a => a.durationInSeconds > 0 && (isRun(a) ? a.distanceInMeters > 0 : isOtherSport(a));

/* Intervals.icu's wellness record carries a lot more than sleep (mood, stress,
   bodyFat, bloodGlucose, menstrualPhase, ...). Teammates agreed to share running
   data, not that — so only the four sleep fields and the day's step count are ever
   read off the response. */
const stepRows = []; // { ownerId, date, steps } for every runner-day that has a step count
async function fetchWellness(apiKey, athleteId, oldest, newest) {
  const raw = await call(apiKey, `/athlete/${athleteId}/wellness?oldest=${oldest}&newest=${newest}`);
  for (const r of raw) if (Number.isFinite(r.steps) && r.steps > 0) stepRows.push({ ownerId: String(athleteId), date: r.id, steps: Math.round(r.steps) });
  require("./stats").noteWellness(athleteId, raw); // latest weight / resting HR / VO2max / fitness for the profile page
  return raw
    .filter(r => r.sleepSecs != null || r.sleepScore != null || r.sleepQuality != null || r.avgSleepingHR != null)
    .map(r => ({
      date: r.id,
      sleepSecs: r.sleepSecs ?? null,
      sleepScore: r.sleepScore ?? null,
      sleepQuality: r.sleepQuality ?? null,
      avgSleepingHR: r.avgSleepingHR ?? null,
    }));
}

function normalizeLap(l) {
  const distance = l.distance, moving = l.moving_time;
  return {
    distanceInMeters: distance != null ? Math.round(distance) : null,
    durationInSeconds: moving != null ? Math.round(moving) : null,
    paceSecPerKm: distance > 0 && moving != null ? Math.round(moving / (distance / 1000)) : null,
    averageHeartRateInBeatsPerMinute: l.average_heartrate ?? null,
    averageCadence: l.average_cadence != null ? Math.round(l.average_cadence) : null,
    elevationGainInMeters: l.total_elevation_gain != null ? Math.round(l.total_elevation_gain) : null,
  };
}

function normalizeStreams(raw) {
  const byType = {};
  (Array.isArray(raw) ? raw : []).forEach(s => { byType[s.type] = s.data; });
  const n = (byType.time || []).length;
  if (!n) return null;
  return {
    timeInSeconds: byType.time || [],
    distanceInMeters: byType.distance || [],
    heartrate: byType.heartrate || [],
    altitudeInMeters: byType.altitude || [],
    // pace, not raw speed, is what a runner reads — convert here so the dashboard doesn't have to.
    paceSecPerKm: (byType.velocity_smooth || []).map(v => (v > 0.3 ? Math.round(1000 / v) : null)),
    // GPS route for the map: privacy-trimmed and thinned out (see route.js). [] when the run has no GPS.
    ...routeFields(raw), // route + sig, see route.js
  };
}

// What Intervals.icu says about the run's heart-rate source (chest strap or wrist): the plain fields whose name
// mentions heart rate, RR/HRV, sensors or the device. Saved with the run's streams, never printed (public CI log).
function hrMeta(full) {
  const out = {};
  for (const [k, v] of Object.entries(full || {}))
    if (/hr|heart|rr|dfa|strap|sensor|device|source/i.test(k) && v !== null && typeof v !== "object") out[k] = typeof v === "string" ? v.slice(0, 60) : v;
  return out;
}

async function fetchDetail(apiKey, activityId) {
  const [full, streamsRaw] = await Promise.all([
    call(apiKey, `/activity/${activityId}?intervals=true`),
    call(apiKey, `/activity/${activityId}/streams.json?types=${STREAM_TYPES}`).catch(() => null),
  ]);
  const laps = Array.isArray(full.icu_intervals) ? full.icu_intervals.map(normalizeLap) : [];
  const streams = streamsRaw ? normalizeStreams(streamsRaw) : null;
  if (streams) streams.hrMeta = hrMeta(full);
  return { activityId, laps, streams };
}

// Which runs need their detail (laps + streams) read from Intervals.icu this sync, most urgent first:
//  1. never stored;
//  2. stored from an older version of the activity: Intervals.icu's `analyzed` time changed (re-analysed, edited,
//     its file replaced), so the stored streams may be out of date;
//  3. stored without streams (the streams call failed): retried every sync;
//  4. stored before revisions were kept (no rev): refreshed a few at a time, so old runs pick up their revision
//     without one huge sync.
// stored: Map activityId -> { rev, hasStreams } from Supabase; revOf(id): the run's `analyzed` time from the list.
function detailsToFetch(activities, stored, revOf, { max = 80, legacyMax = 30 } = {}) {
  const tiers = [[], [], [], []];
  for (const a of activities) {
    const id = String(a.activityId), s = stored.get(id), rev = revOf(id) || null;
    if (!s) tiers[0].push(a);
    else if (s.hasStreams && s.rev && rev && s.rev !== rev) tiers[1].push(a);
    else if (!s.hasStreams) tiers[2].push(a);
    else if (!s.rev && rev) tiers[3].push(a);
  }
  return [...tiers[0], ...tiers[1], ...tiers[2], ...tiers[3].slice(0, legacyMax)].slice(0, max);
}

async function fetchDetails(activities, keyOf, revOf = () => null) {
  fs.mkdirSync(DETAIL_DIR, { recursive: true });
  const stored = await supa.getDetailStates(activities.map(a => String(a.activityId)));
  const todo = detailsToFetch(activities, stored, revOf);
  console.log(`\n${todo.length} run detail(s) to read from Intervals.icu (new, revised, missing streams or not yet versioned)...`);
  let fetched = 0, failed = 0;
  for (const a of todo) {
    try {
      const detail = await fetchDetail(keyOf(a.ownerId), a.activityId);
      if (detail.streams) detail.streams.rev = revOf(String(a.activityId)) || null; // the version these streams belong to
      fs.writeFileSync(path.join(DETAIL_DIR, `${a.activityId}.json`), JSON.stringify(detail));
      await supa.upsertActivityDetail(String(a.activityId), detail.laps, detail.streams, new Date().toISOString());
      fetched++;
    } catch (e) {
      console.error(`  a run's detail fetch failed (${e.message})`); // no ids in the public log
      failed++;
    }
  }
  console.log(`Details: ${fetched} read from Intervals.icu, ${failed} failed.`);
}

async function discover(cfg) {
  console.log("--- checking your own account ---");
  let me;
  try {
    me = await call(cfg.apiKey, "/athlete/0/profile");
    const ath = me.athlete || me;
    console.log(`OK. Logged in as: ${ath.name || "(no name)"}   athlete id: ${ath.id}`);
  } catch (e) {
    console.log(`FAILED: ${e.message}`);
    console.log(e.body || "");
    console.log("\nIf this is a 401/403 the API key is wrong. Regenerate it at intervals.icu/settings > Developer Settings.");
    return;
  }

  console.log("\n--- who else can this key reach? (the coach question) ---");
  // No documented endpoint for 'athletes I coach'; probe the plausible ones.
  for (const ep of ["/athlete/0/athletes", "/athlete/0/followers", "/athlete/0/following", "/athletes"]) {
    try {
      const r = await call(cfg.apiKey, ep);
      const n = Array.isArray(r) ? r.length : Object.keys(r).length;
      console.log(`  ${ep}  ->  OK (${n} entries)`);
      if (Array.isArray(r) && r.length) console.log("      " + JSON.stringify(r[0]).slice(0, 200));
    } catch (e) {
      console.log(`  ${ep}  ->  ${e.status || e.message}`);
    }
  }

  console.log("\n--- one raw activity, to confirm field names ---");
  const acts = await call(cfg.apiKey, `/athlete/0/activities?oldest=${isoDaysAgo(DAYS_BACK)}&newest=${today()}`);
  console.log(`Found ${acts.length} activities in the last ${DAYS_BACK} days.`);
  if (acts.length) {
    console.log("Field names present on the most recent one:");
    console.log("  " + Object.keys(acts[0]).join(", "));
    console.log("\nNormalized by this script:");
    console.log(JSON.stringify(normalize(acts[0], "me"), null, 2));
  } else {
    console.log("No activities yet — connect Garmin in intervals.icu settings and sync a run, then rerun.");
  }
}

// Tells notify-push to alert whoever's set up for "run completed" alerts (Eyal, by default).
// Best-effort: a sync must never fail because a notification couldn't be sent, and this does
// nothing until SYNC_SECRET is set up (both here and as a matching Supabase Edge Function secret).
async function notifyNewRuns(runs) {
  const url = process.env.SUPABASE_URL ||
    (fs.existsSync(path.join(__dirname, "supabase-url.txt")) ? fs.readFileSync(path.join(__dirname, "supabase-url.txt"), "utf8").trim() : "");
  const secret = process.env.SYNC_SECRET ||
    (fs.existsSync(SYNC_SECRET_PATH) ? fs.readFileSync(SYNC_SECRET_PATH, "utf8").trim() : "");
  if (!url || !secret) {
    console.log(`(skipping run-completed notification for ${runs.length} new run(s) — SYNC_SECRET not set up yet)`);
    return;
  }
  try {
    const res = await fetch(`${url.replace(/\/$/, "")}/functions/v1/${PUSH_FUNCTION}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sync-secret": secret },
      body: JSON.stringify({ type: "new_run", runs }),
    });
    console.log(`Run-completed notification: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  } catch (e) {
    console.error("Run-completed notification failed:", e.message);
  }
}

async function fetchAll(cfg) {
  const athletes = cfg.athletes && cfg.athletes.length ? cfg.athletes : [{ id: "0", name: "אני" }];
  const oldest = isoDaysAgo(DAYS_BACK), newest = today();
  // Same window as the Intervals.icu query above, as epoch seconds — used to check for
  // runs that used to be in Supabase but no longer come back from Intervals.icu (deleted,
  // or no longer qualifies as a run), within that window, and remove them.
  const oldestEpoch = Math.floor(new Date(oldest).getTime() / 1000);
  const newestEpoch = Math.floor(new Date(newest).getTime() / 1000) + 86400; // include all of "today"
  const runners = [], activities = [], sleep = [], newRuns = [];
  const revById = {}; // activityId -> Intervals.icu's last analysis time, to spot revised activities
  const keyByAthlete = {}; // needed again in fetchDetails, since laps/streams are per-activity calls
  const fetchedAt = new Date().toISOString();

  for (let i = 0; i < athletes.length; i++) {
    const ath = athletes[i];
    const key = ath.apiKey || cfg.apiKey; // an athlete may supply their own key
    keyByAthlete[ath.id] = key;
    try {
      const raw = await call(key, `/athlete/${ath.id}/activities?oldest=${oldest}&newest=${newest}`);
      const mine = raw.map(a => normalize(a, ath.id)).filter(keepActivity);
      for (const r of raw) revById[String(r.id)] = r.analyzed || r.icu_sync_date || null; // detail version (not stored on activities)
      activities.push(...mine);
      const device = (mine.find(a => isRun(a) && a.deviceName) || mine.find(a => a.deviceName))?.deviceName || ""; // the running watch, not a bike computer
      runners.push({ id: ath.id, name: ath.name || ath.id, device, slot: (i % 8) + 1 });
      const runCount = mine.filter(isRun).length;
      console.log(`#${i + 1}: ${runCount} runs${mine.length > runCount ? `, ${mine.length - runCount} other workout(s)` : ""}`);

      try {
        // "Missing from the list endpoint" is NOT reliable proof of deletion — confirmed
        // by testing: two of Saar's real, still-existing runs were absent from this same
        // list call for no discoverable reason (no private/hidden flag, nothing), while
        // still fetchable directly by id. So a list-miss is only a CANDIDATE; only an
        // actual 404 on GET /activity/{id} counts as confirmed-deleted. Any other outcome
        // (still 200, or the check itself fails) means "keep it" — never delete on
        // ambiguous evidence.
        const existingIds = await supa.getActivityIds(ath.id, oldestEpoch, newestEpoch);
        // Runs genuinely new to Supabase (never synced before) — feeds the "someone finished a
        // run" push notification sent once the whole sync is done. An already-known run being
        // re-synced (e.g. its stats changed) doesn't count, even though it's still in `mine`.
        const existingSet = new Set(existingIds.map(String));
        for (const a of mine.filter(isRun)) { // the push is about runs only
          if (!existingSet.has(String(a.activityId))) {
            newRuns.push({
              activityId: a.activityId, ownerId: a.ownerId, ownerName: ath.name || ath.id,
              distanceInMeters: a.distanceInMeters, durationInSeconds: a.durationInSeconds,
            });
          }
        }
        const freshIds = new Set(mine.map(a => String(a.activityId)));
        const candidateIds = existingIds.filter(id => !freshIds.has(String(id)));
        const confirmedGoneIds = [], stillExistsIds = [];
        for (const id of candidateIds) {
          const stillThere = await call(key, `/activity/${id}`).then(() => true).catch(e => e.status !== 404);
          (stillThere ? stillExistsIds : confirmedGoneIds).push(id);
        }
        if (confirmedGoneIds.length) {
          await supa.deleteActivities(confirmedGoneIds);
          console.log(`#${i + 1}: removed ${confirmedGoneIds.length} run(s) confirmed deleted on Intervals.icu`);
        }
        if (stillExistsIds.length) {
          await supa.hideActivities(stillExistsIds);
          console.log(`#${i + 1}: hid ${stillExistsIds.length} run(s) missing from the list but not confirmed deleted`);
        }
      } catch (e) {
        console.error(`#${i + 1}: deleted-run check failed (${e.message})`);
      }

      try {
        const nights = await fetchWellness(key, ath.id, oldest, newest);
        for (const n of nights) sleep.push({ ownerId: ath.id, ...n });
        console.log(`#${i + 1}: ${nights.length} night(s) of sleep data`);
      } catch (e) {
        console.error(`#${i + 1}: sleep fetch failed (${e.message})`);
      }

      try { require("./stats").noteAthlete(ath.id, await call(key, `/athlete/${ath.id}`)); } // weight, max HR, threshold HR/pace
      catch (e) { console.error(`#${i + 1}: athlete settings not readable (${e.message})`); }
    } catch (e) {
      console.error(`#${i + 1}: FAILED (${e.message}) ${e.body || ""}`);
    }
  }

  if (!activities.length) {
    console.error("\nNo activities fetched — data.json not written (the dashboard keeps its demo data).");
    process.exit(1);
  }

  await supa.upsertRunners(runners.map(r => ({ id: String(r.id), name: r.name, device: r.device })));
  await supa.upsertActivities(activities.map(a => ({
    activityId: String(a.activityId), ownerId: String(a.ownerId), activityName: a.activityName,
    activityType: a.activityType, startTimeInSeconds: a.startTimeInSeconds, distanceInMeters: a.distanceInMeters,
    durationInSeconds: a.durationInSeconds, averageHeartRateInBeatsPerMinute: a.averageHeartRateInBeatsPerMinute,
    deviceName: a.deviceName, fetchedAt, hidden: false, // always un-hide anything Intervals.icu currently confirms
    movingSeconds: a.movingSeconds,
  })));
  if (sleep.length) {
    await supa.upsertSleep(sleep.map(s => ({
      ownerId: String(s.ownerId), date: s.date, sleepSecs: s.sleepSecs, sleepScore: s.sleepScore,
      sleepQuality: s.sleepQuality, avgSleepingHR: s.avgSleepingHR, fetchedAt,
    })));
  }
  // Daily step counts for the home page's "Daily steps" graph (supabase/daily_steps.sql). Like records, never allowed to fail the sync.
  try { if (stepRows.length) await require("./steps").saveSteps(stepRows); }
  catch (e) { console.error(`Steps skipped (${e.message}) — has supabase/daily_steps.sql been run?`); }
  // Profile numbers (supabase/runner_stats.sql). Same rule: never allowed to fail the sync.
  try { await require("./stats").saveStats(); }
  catch (e) { console.error(`Profile stats skipped (${e.message}) — has supabase/runner_stats.sql been run?`); }
  if (newRuns.length) await notifyNewRuns(newRuns);
  // Save any new personal records (supabase/records.sql). Never lets a missing table or a hiccup fail the sync.
  try { await require("./records").updateRecords(); }
  catch (e) { console.error(`Records update skipped (${e.message}) — has supabase/records.sql been run?`); }

  activities.sort((a, b) => b.startTimeInSeconds - a.startTimeInSeconds);
  // The weekly plan is now edited directly in the dashboard (writes straight to
  // plan_history from the browser), so this script only reads it back for data.json —
  // every week ever seen, not just the current one, so the dashboard can page back.
  const planHistoryRows = await supa.getPlanHistory();
  const planHistory = {};
  for (const row of planHistoryRows) {
    planHistory[row.ownerId] ??= {};
    planHistory[row.ownerId][row.weekStart] ??= new Array(7).fill(null);
    planHistory[row.ownerId][row.weekStart][row.weekday] = row.text;
  }

  fs.writeFileSync(OUT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    source: "intervals.icu",
    runners, activities, sleep, planHistory,
  }, null, 2));
  console.log(`\nWrote ${activities.length} runs from ${runners.length} runners -> data.json` +
    ` (+ ${sleep.length} night(s) of sleep data, ${planHistoryRows.length} plan-history row(s) total)`);

  await fetchDetails(activities, ownerId => keyByAthlete[ownerId], id => revById[id]);
  // Monthly heart-rate thresholds (supabase/hr_thresholds.sql, hr-thresholds.js), after the new runs' streams are
  // stored so they count this time. Never allowed to fail the sync.
  try {
    const maxHr = Object.fromEntries((require("./stats").buildRows().fitness || []).map(r => [r.ownerId, r.maxHR]));
    await require("./hr-thresholds").saveThresholds(athletes.map(a => String(a.id)).filter(id => id !== "0"), { maxHrOf: id => maxHr[id] || null });
  } catch (e) { console.error(`Heart-rate thresholds skipped (${e.message.slice(0, 120)}) — has supabase/hr_thresholds.sql been run?`); }
  console.log("Refresh the dashboard to see them.");
}

// Only auto-run as a script (`node fetch-data.js`) — not when required by tests.
if (require.main === module) {
  (async () => {
    const cfg = loadConfig();
    try {
      // New runners come from the app's runners table too, so the secret roster needn't change for them.
      if (cfg.athletes && cfg.athletes.length) {
        const before = cfg.athletes.length;
        cfg.athletes = await require("./roster").withAppRunners(cfg.athletes, supa.getRunners);
        if (cfg.athletes.length > before) console.log(`Runner list: ${cfg.athletes.length - before} runner(s) added from the app's runners table.`);
      }
      if (process.argv[2] === "discover") await discover(cfg);
      else await fetchAll(cfg);
    } catch (e) {
      console.error("Error:", e.message);
      if (e.body) console.error(e.body);
      process.exit(1);
    }
  })();
}

module.exports = { normalize, normalizeLap, normalizeStreams, keepActivity, hrMeta, detailsToFetch };
