/*
 * Write test: can we PUSH a planned workout into a runner's Intervals.icu calendar
 * (and from there to their watch), not only read from it?
 *
 *   node push-plan.js test [athleteId] [YYYY-MM-DD] [workout.txt]
 *                                     create one planned run (default: me, tomorrow, the workout below)
 *   node push-plan.js push <athleteId> <YYYY-MM-DD> <workout.txt>
 *                                     the same, for real: named after the file, without the test tag,
 *                                     and also saved as that athlete's day in the dashboard's plan
 *                                     (Supabase plan_history). A first line "Plan: <text>" in the file
 *                                     is the dashboard text (else the workout's name), and is not sent
 *                                     to Intervals.icu.
 *   node push-plan.js list [athleteId] [YYYY-MM-DD]   show the planned events on that day
 *   node push-plan.js show <athleteId> <eventId>      print the steps Intervals parsed (what the watch gets)
 *   node push-plan.js delete <athleteId> <eventId>    remove an event this script created
 *   node push-plan.js uidrepeat <athlete> <day> <uid> re-send one event with the same uid (upsert test), count copies
 *
 *   node push-plan.js roster                          per runner: own key or shared key, and whether reading works
 *   node push-plan.js recent                          per runner: activities Intervals.icu has in the last 45 days
 *                                                     (count and newest date only, to check the upstream data)
 *   node push-plan.js probe                           per runner: can we write? creates a NOTE on a past date
 *                                                     (notes never go to the watch) and deletes it at once
 *
 * <athlete> is "0" (the owner of the API key), a real Intervals id, or "#N": the N-th runner
 * in the roster (ATHLETES_JSON in CI, else config.json). Output names runners only as "#N"
 * and never prints ids or keys, because CI logs of this public repository are public.
 * Key: the runner's own apiKey from the roster if it has one, else INTERVALS_API_KEY or key.txt.
 */

const fs = require("fs");
const path = require("path");

const PD = require("./plan-dates");

const BASE = "https://intervals.icu/api/v1";
const TAG = "[dashboard push test]"; // marks what this script created, so it is easy to spot and delete

// The private roster plus the app's runners table (roster.js), read once at start by main(); "#N" numbers
// of the private roster never shift, runners added in the app follow it.
let ROSTER = null;
function loadRoster() {
  if (ROSTER) return ROSTER;
  return maskRoster(loadPrivateRoster());
}
function maskRoster(list) {
  if (process.env.GITHUB_ACTIONS) // hide ids and keys from the public log, whatever prints them
    for (const r of list) for (const v of [r.id, r.apiKey]) if (v && v !== "0") console.log(`::add-mask::${v}`);
  return list;
}
function loadPrivateRoster() {
  let list = [];
  try {
    if (process.env.ATHLETES_JSON) list = JSON.parse(process.env.ATHLETES_JSON);
    else {
      const cfgPath = path.join(__dirname, "config.json");
      if (fs.existsSync(cfgPath)) list = JSON.parse(fs.readFileSync(cfgPath, "utf8")).athletes || [];
    }
  } catch (e) {
    console.error("The roster is not valid JSON."); // never echo its contents
    process.exit(1);
  }
  return list;
}

function sharedKey() {
  if (process.env.INTERVALS_API_KEY) return process.env.INTERVALS_API_KEY;
  const keyPath = path.join(__dirname, "key.txt");
  const k = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, "utf8").trim() : "";
  if (k) return k;
  console.error("No API key: set INTERVALS_API_KEY or put it in key.txt.");
  process.exit(1);
}

// -> { id, key, label, ownKey }
function resolveAthlete(arg = "0") {
  const roster = loadRoster();
  let row;
  if (/^#\d+$/.test(arg)) {
    row = roster[+arg.slice(1) - 1];
    if (!row) { console.error(`No runner ${arg}: the roster has ${roster.length}.`); process.exit(1); }
  } else {
    row = roster.find(r => r.id === arg) || { id: arg };
  }
  const label = /^#/.test(arg) ? arg : arg === "0" ? "0 (key owner)" : "#" + (roster.indexOf(row) + 1 || "?");
  return { id: row.id, key: row.apiKey || sharedKey(), label, ownKey: !!row.apiKey };
}

async function call(key, method, endpoint, body) {
  const res = await fetch(BASE + endpoint, {
    method,
    headers: {
      Authorization: "Basic " + Buffer.from("API_KEY:" + key).toString("base64"),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} on ${method} ${endpoint}`);
    err.status = res.status;
    err.body = text.slice(0, 400);
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);

// Intervals.icu workout text: each "- " line is a step, and a "Nx" header repeats the
// steps under it. Sections named Warmup / Cooldown become warm-up / cool-down steps.
// "m" means MINUTES; distances are written in km (0.4km, not 400m).
// Paces are absolute (min:sec per km), so they do not depend on the threshold pace set
// in Intervals. Change them to your own paces, or pass a text file with your own workout.
const WORKOUT_NAME = "5x1km";
const WORKOUT_TEXT = [
  "Warmup",
  "- 15m 5:50-6:20/km Pace intensity=warmup",
  "",
  "Main set 5x",
  "- 1km 4:20-4:30/km Pace intensity=active",
  "- 2m 6:30-7:30/km Pace intensity=recovery",
  "",
  "Cooldown",
  "- 10m 5:50-6:30/km Pace intensity=cooldown",
].join("\n");

const fmtTime = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const fmtLen = st => st.distance ? `${+(st.distance / 1000).toFixed(2)} km` : st.duration ? fmtTime(st.duration) + " min" : "until lap button";

// The target as Intervals stores it (its units vary: %pace, zones, absolute pace), printed raw.
function fmtTarget(st) {
  const t = st.pace || st.hr || st.power;
  if (!t) return "no target";
  const kind = st.pace ? "pace" : st.hr ? "HR" : "power";
  return `${kind} ${JSON.stringify(t)}`;
}

function printSteps(steps, indent = "  ") {
  for (const st of steps) {
    const role = (st.warmup ? "warm-up " : st.cooldown ? "cool-down " : "") + (st.intensity ? `[${st.intensity}] ` : "") + (st.text ? `"${st.text}" ` : "");
    if (st.reps && st.steps) {
      console.log(`${indent}${st.reps}x repeat:`);
      printSteps(st.steps, indent + "    ");
    } else {
      console.log(`${indent}- ${role}${fmtLen(st)}  ${fmtTarget(st)}`);
    }
  }
}

function report(ev) {
  const doc = ev.workout_doc;
  if (!doc || !doc.steps || !doc.steps.length) {
    console.log("NOT a structured workout: Intervals did not parse any steps from the description.");
    return;
  }
  console.log(`Structured workout, ${doc.steps.length} top-level steps` +
    (doc.duration ? `, about ${fmtTime(doc.duration)} min` : "") +
    (doc.distance ? `, about ${(doc.distance / 1000).toFixed(1)} km` : "") + ":");
  printSteps(doc.steps);
  if (process.env.DEBUG) console.log(JSON.stringify(doc, null, 2));
}

// Owner's rule (CLAUDE.md): every step line carries its Garmin step type explicitly. -> the step lines without one.
const STEP_TYPES = ["warmup", "active", "recovery", "rest", "cooldown"];
function untypedSteps(description) {
  return description.split(/\r?\n/).map(l => l.trim())
    .filter(l => l.startsWith("- ") && !STEP_TYPES.some(t => new RegExp(`(^|\\s)intensity=${t}(\\s|$)`).test(l)));
}

// A workout file may start with "Plan: <text>": the dashboard's text for that day.
// -> { planText (or null), description (the rest, sent to Intervals.icu) }
// It may also have a "Name: <text>" line (before or after Plan:): the event's name in Intervals.icu,
// for names the file name can't carry (Hebrew, dashes). Neither line is sent in the description.
// In Intervals.icu workout text "m" means minutes, so "- 200m" is a 200-minute step, not 200 metres
// (it happened on 27 Dec). A step of 100 minutes or more is almost surely metres: write 0.2km instead.
function metreLikeSteps(description) {
  return description.split(/\r?\n/).map(l => l.trim())
    .filter(l => l.startsWith("- ") && /(^|\s)\d{3,}m(\s|$)/.test(l));
}

function splitPlanLine(fileText) {
  let rest = fileText.replace(/^\uFEFF/, ""), planText = null, name = null;
  for (;;) {
    const m = rest.match(/^[ \t]*(Plan|Name):[ \t]*(.*?)[ \t]*\r?\n/i);
    if (!m) break;
    if (/^plan$/i.test(m[1])) planText = m[2] || null; else name = m[2] || null;
    rest = rest.slice(m[0].length);
  }
  if (rest.length === fileText.replace(/^\uFEFF/, "").length) return { planText, name, description: fileText }; // no header lines: unchanged
  return { planText, name, description: rest.replace(/^\s*\n/, "") };
}

// The plan_history row for one day, keyed the way the dashboard stores weeks
// (plan-dates.js: weekStart is the Saturday before the week's Sunday, weekday 0 = Sunday).
function planRow(ownerId, day, text) {
  return { ownerId, weekStart: PD.planWeekKey(PD.sundayOf(day)), weekday: PD.weekdayOf(day), text, fetchedAt: new Date().toISOString() };
}

const haveSupabase = () =>
  !!(process.env.SUPABASE_URL || fs.existsSync(path.join(__dirname, "supabase-url.txt"))) &&
  !!(process.env.SUPABASE_SERVICE_KEY || fs.existsSync(path.join(__dirname, "supabase-key.txt")));

// Save the pushed workout as that athlete's day in the dashboard. Only that athlete's row is written.
async function saveToDashboard(ath, day, text) {
  if (!haveSupabase()) {
    console.log("Dashboard plan NOT saved: no Supabase credentials here (SUPABASE_URL / SUPABASE_SERVICE_KEY).");
    process.exitCode = 1;
    return;
  }
  let ownerId = ath.id;
  if (ownerId === "0") ownerId = String((await call(ath.key, "GET", "/athlete/0")).id); // the key owner's real id
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${ownerId}`);
  try {
    await require("./supabase").upsertPlanDays([planRow(ownerId, day, text)]);
    console.log(`Dashboard plan saved for athlete ${ath.label} on ${day}: "${text}"`);
  } catch (e) {
    console.log(`Dashboard plan NOT saved (${e.message}).`);
    process.exitCode = 1;
  }
}

async function main() {
  const [cmd = "test", a1, a2, a3] = process.argv.slice(2);
  if (haveSupabase()) ROSTER = maskRoster(await require("./roster").withAppRunners(loadPrivateRoster(), require("./supabase").getRunners));

  if (cmd === "roster") {
    const roster = loadRoster();
    const day = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < roster.length; i++) {
      const ath = resolveAthlete("#" + (i + 1));
      let read;
      try { await call(ath.key, "GET", `/athlete/${ath.id}/events?oldest=${day}&newest=${day}`); read = "read OK"; }
      catch (e) { read = `read failed (HTTP ${e.status})`; }
      console.log(`#${i + 1}  ${ath.id === "0" ? "key owner" : ath.ownKey ? "own key" : "shared key"}  ${read}`);
    }
    return;
  }

  if (cmd === "recent") {
    const roster = loadRoster();
    const iso = d => new Date(d).toISOString().slice(0, 10);
    const oldest = iso(Date.now() - 45 * 86400000), newest = iso(Date.now() + 86400000);
    for (let i = 0; i < roster.length; i++) {
      const ath = resolveAthlete("#" + (i + 1));
      try {
        const acts = await call(ath.key, "GET", `/athlete/${ath.id}/activities?oldest=${oldest}&newest=${newest}`);
        const dates = acts.map(a => (a.start_date_local || "").slice(0, 10)).filter(Boolean).sort();
        console.log(`#${i + 1}  ${acts.length} activities since ${oldest}` + (dates.length ? `, newest ${dates[dates.length - 1]}` : ""));
      } catch (e) {
        console.log(`#${i + 1}  read failed (HTTP ${e.status})`);
      }
    }
    return;
  }

  if (cmd === "probe") {
    const roster = loadRoster();
    const day = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10); // over a year back
    let leftover = 0;
    for (let i = 0; i < roster.length; i++) {
      const ath = resolveAthlete("#" + (i + 1));
      let created;
      try {
        created = await call(ath.key, "POST", `/athlete/${ath.id}/events`,
          { category: "NOTE", start_date_local: `${day}T00:00:00`, name: `${TAG} write check`, description: "Deleted right away." });
      } catch (e) {
        console.log(`#${i + 1}  write FAILED (HTTP ${e.status})`);
        continue;
      }
      try {
        await call(ath.key, "DELETE", `/athlete/${ath.id}/events/${created.id}`);
        console.log(`#${i + 1}  write OK (note created and deleted)`);
      } catch (e) {
        leftover++;
        console.log(`#${i + 1}  write OK, but deleting the note FAILED (HTTP ${e.status}): delete #${i + 1} ${created.id}`);
      }
    }
    if (leftover) process.exitCode = 1;
    return;
  }

  // Watch sync settings only: athlete fields whose name mentions garmin/upload, booleans only
  // (nothing personal is printed, the CI log is public).
  // Read-only: did activities or wellness that are not this athlete's land in his calendar on <day>?
  // Compares with the key owner's same day. Prints counts, sources and yes/no only (the CI log is public).
  if (cmd === "compare") {
    const ath = resolveAthlete(a1);
    const owner = resolveAthlete("0");
    const day = a2 || new Date().toISOString().slice(0, 10);
    const [mine, his] = await Promise.all([ath, owner].map(x => call(x.key, "GET", `/athlete/${x.id}/activities?oldest=${day}&newest=${day}`)));
    const count = (list, f) => Object.entries(list.reduce((m, a) => (m[f(a) || "?"] = (m[f(a) || "?"] || 0) + 1, m), {})).map(([k, v]) => `${k} x${v}`).join(", ") || "none";
    console.log(`${ath.label} activities on ${day}: ${mine.length} (source: ${count(mine, a => a.source)}; type: ${count(mine, a => a.type)})`);
    console.log(`key owner activities on ${day}: ${his.length} (source: ${count(his, a => a.source)})`);
    const t = a => Date.parse(a.start_date || a.start_date_local);
    const same = mine.filter(m => his.some(h => Math.abs(t(m) - t(h)) < 120000 &&
      Math.abs((m.distance || 0) - (h.distance || 0)) <= Math.max(50, 0.02 * (h.distance || 0))));
    console.log(`${ath.label} activities that match a key-owner activity (start within 2 min, same distance): ${same.length}`);
    for (const m of same) { // exact equality of several measured fields = the same recording, not two people running together
      const h = his.find(h => Math.abs(t(m) - t(h)) < 120000);
      const keys = ["start_date", "distance", "moving_time", "elapsed_time", "average_heartrate", "max_heartrate", "total_elevation_gain", "device_name", "external_id"];
      console.log(`  identical fields: ${keys.filter(k => m[k] != null && m[k] === h[k]).join(", ") || "none"};` +
        ` different: ${keys.filter(k => m[k] != null && h[k] != null && m[k] !== h[k]).join(", ") || "none"}`);
    }
    const [w1, w2] = await Promise.all([ath, owner].map(x => call(x.key, "GET", `/athlete/${x.id}/wellness?oldest=${day}&newest=${day}`).catch(e => ({ err: e.status }))));
    if (w1.err || w2.err) { console.log(`wellness: read failed (HTTP ${w1.err || w2.err})`); return; }
    const a = w1[0] || {}, b = w2[0] || {};
    const fields = ["steps", "restingHR", "hrv", "sleepSecs", "weight", "vo2max", "spO2", "kcalConsumed", "sleepScore"];
    const present = fields.filter(f => a[f] != null);
    const equal = present.filter(f => b[f] != null && a[f] === b[f]);
    console.log(`${ath.label} wellness on ${day}: ${present.length ? "has " + present.join(", ") : "none"}`);
    console.log(`  identical to the key owner's value: ${equal.length ? equal.join(", ") : "none"}`);
    return;
  }

  // Read-only: planned events from <day> to <to>, and any field that looks like a watch-sync marker
  // (name mentions garmin/upload/sync/external/pushed). Booleans print as is, other values only as "set".
  if (cmd === "events") {
    const ath = resolveAthlete(a1 || "0");
    const from = a2 || tomorrow(), to = a3 || from;
    const evs = await call(ath.key, "GET", `/athlete/${ath.id}/events?oldest=${from}&newest=${to}`);
    if (!evs.length) console.log(`No events ${from}..${to}.`);
    for (const e of evs) {
      const marks = Object.entries(e).filter(([k]) => /garmin|upload|sync|external|pushed|sent/i.test(k))
        .map(([k, v]) => `${k}=${typeof v === "boolean" ? v : v == null ? "empty" : "set"}`);
      console.log(`${(e.start_date_local || "").slice(0, 10)}  ${e.id}  ${e.category}  ${e.name}  |  ${marks.join("  ") || "no sync fields"}  |  push_errors=${JSON.stringify(e.push_errors ?? null)}  updated=${e.updated || "?"}`);
    }
    return;
  }

  // Controlled test of the workout builder (owner-approved): re-send an existing event with the SAME uid
  // and upsertOnUid=true, then count the events with that uid. 1 = upsert updates in place; 2 = it duplicates.
  // Refuses unless exactly one event with that uid exists on that day first. Ids are not printed.
  if (cmd === "uidrepeat") {
    if (!a1 || !a2 || !a3 || !/^wb_[0-9a-z]{8,40}$/.test(a3)) { console.error("usage: node push-plan.js uidrepeat <athlete> <YYYY-MM-DD> <wb_uid>"); process.exit(1); }
    const ath = resolveAthlete(a1);
    const q = `/athlete/${ath.id}/events?oldest=${a2}&newest=${a2}`;
    const before = (await call(ath.key, "GET", q)).filter(e => e.uid === a3);
    console.log(`${ath.label} ${a2}: events with this uid before: ${before.length}`);
    if (before.length !== 1) { console.log("STOP: expected exactly one; nothing sent."); process.exitCode = 1; return; }
    const ev = before[0];
    console.log(`before: name="${ev.name}"  push_errors=${JSON.stringify(ev.push_errors ?? null)}`);
    report(ev);
    const body = { category: ev.category, type: ev.type, uid: ev.uid, start_date_local: ev.start_date_local, name: ev.name, description: ev.description };
    const back = await call(ath.key, "POST", `/athlete/${ath.id}/events?upsertOnUid=true`, body);
    console.log(`repeat POST answered: same event id as before = ${String(back && back.id) === String(ev.id)}`);
    const after = (await call(ath.key, "GET", q)).filter(e => e.uid === a3);
    console.log(`events with this uid after: ${after.length}  ${after.length === 1 ? "(upsert updated in place)" : "(DUPLICATE: stop and report)"}`);
    for (const e of after) { console.log(`after: same id = ${String(e.id) === String(ev.id)}  push_errors=${JSON.stringify(e.push_errors ?? null)}`); report(e); }
    if (after.length !== 1) process.exitCode = 1;
    return;
  }

  // Read-only: which id-like fields an event keeps (uid, external_id, ...), from the single-event read
  // and from the day's list. Values are printed only for those fields; athlete ids are never printed.
  if (cmd === "eventkeys") {
    if (!a1 || !a2 || !a3) { console.error("usage: node push-plan.js eventkeys <athlete> <eventId> <YYYY-MM-DD>"); process.exit(1); }
    const ath = resolveAthlete(a1);
    const idish = k => /uid|external|_id$|^id$|paired|source|origin/i.test(k) && !/athlete/i.test(k);
    const show = (label, e) => {
      console.log(`${label}: keys = ${Object.keys(e).sort().join(", ")}`);
      for (const [k, v] of Object.entries(e)) if (idish(k)) console.log(`  ${k} = ${JSON.stringify(v)}`);
    };
    show("single event", await call(ath.key, "GET", `/athlete/${ath.id}/events/${a2}`));
    const day = await call(ath.key, "GET", `/athlete/${ath.id}/events?oldest=${a3}&newest=${a3}`);
    console.log(`day list ${a3}: ${day.length} event(s)`);
    for (const e of day) show(`list item ${e.id}`, e);
    return;
  }

  // Controlled test (owner-approved): does Intervals.icu keep an external_id we send with the coach's API key?
  // One plain create (no upsert) on a day with no other workout, read back by id and in the day list,
  // then (only with "delete") the test event is removed. Never re-sent. Athlete ids are not printed.
  if (cmd === "extidtest") {
    if (!a1 || !a2 || !/^\d{4}-\d{2}-\d{2}$/.test(a2) || (a3 && a3 !== "delete")) { console.error("usage: node push-plan.js extidtest <athlete> <YYYY-MM-DD> [delete]"); process.exit(1); }
    const ath = resolveAthlete(a1);
    const q = `/athlete/${ath.id}/events?oldest=${a2}&newest=${a2}`;
    const before = await call(ath.key, "GET", q);
    if (before.some(e => e.category === "WORKOUT")) { console.log(`STOP: ${a2} already has a workout; nothing sent.`); process.exitCode = 1; return; }
    const extId = "wbtest_" + require("crypto").randomBytes(8).toString("hex");
    const body = { category: "WORKOUT", type: "Run", start_date_local: `${a2}T00:00:00`, name: "WB external_id test - not a real workout",
      external_id: extId, description: "Main set\n- 1km 5:00-5:30/km Pace\n" };
    const created = await call(ath.key, "POST", `/athlete/${ath.id}/events`, body);
    console.log(`created: external_id in the answer = ${JSON.stringify(created.external_id ?? null)}  (sent ${extId})  push_errors=${JSON.stringify(created.push_errors ?? null)}`);
    const one = await call(ath.key, "GET", `/athlete/${ath.id}/events/${created.id}`);
    console.log(`read by id: external_id kept exactly = ${one.external_id === extId}  (${JSON.stringify(one.external_id ?? null)})  uid=${JSON.stringify(one.uid ?? null)}`);
    report(one);
    const day = await call(ath.key, "GET", q);
    const hits = day.filter(e => e.external_id === extId);
    console.log(`day list: ${day.length} event(s), ${hits.length} with this external_id, same id = ${hits.length === 1 && String(hits[0].id) === String(created.id)}`);
    if (a3 === "delete") {
      await call(ath.key, "DELETE", `/athlete/${ath.id}/events/${created.id}`);
      const left = (await call(ath.key, "GET", q)).filter(e => String(e.id) === String(created.id)).length;
      console.log(`test event deleted; still listed: ${left}`);
    }
    return;
  }

  // Read-only: the run sport settings Intervals.icu uses to turn pace targets into Garmin targets
  // (threshold pace), and an event's own "target" setting. Only those fields are printed.
  if (cmd === "pacesettings") {
    const ath = resolveAthlete(a1 || "0");
    const ss = await call(ath.key, "GET", `/athlete/${ath.id}/sport-settings`);
    for (const x of ss || []) {
      if (!(x.types || []).some(t => /run/i.test(t))) continue;
      console.log(`${(x.types || []).join(",")}: threshold_pace=${JSON.stringify(x.threshold_pace ?? null)} pace_units=${JSON.stringify(x.pace_units ?? null)} default target? ${JSON.stringify(x.workout_target ?? x.target ?? null)}`);
    }
    if (a2) { const e = await call(ath.key, "GET", `/athlete/${ath.id}/events/${a2}`); console.log(`event ${a2}: target=${JSON.stringify(e.target ?? null)}`); }
    return;
  }

  if (cmd === "garmin") {
    const ath = resolveAthlete(a1 || "0");
    const a = await call(ath.key, "GET", `/athlete/${ath.id}`);
    const hits = Object.entries(a).filter(([k, v]) => /garmin|upload/i.test(k) && typeof v === "boolean");
    console.log(`${ath.label}: ` + (hits.length ? hits.map(([k, v]) => `${k}=${v}`).join("  ") : "no garmin/upload switches in the athlete record"));
    return;
  }

  if (cmd === "delete" || cmd === "show") {
    if (!a1 || !a2) { console.error(`usage: node push-plan.js ${cmd} <athlete> <eventId>`); process.exit(1); }
    const ath = resolveAthlete(a1);
    if (cmd === "delete") {
      await call(ath.key, "DELETE", `/athlete/${ath.id}/events/${a2}`);
      console.log(`Deleted event ${a2} from athlete ${ath.label}.`);
    } else {
      const ev = await call(ath.key, "GET", `/athlete/${ath.id}/events/${a2}`);
      console.log(`${ev.id}  ${ev.start_date_local}  ${ev.name}`);
      report(ev);
      // Raw fields of labelled steps (e.g. "Press lap"), to see how Intervals stored them. No athlete data in a step.
      const walk = st => (st || []).forEach(x => { if (x.steps) walk(x.steps); else if (x.text) console.log("raw step:", JSON.stringify(x)); });
      walk(ev.workout_doc && ev.workout_doc.steps);
    }
    return;
  }

  if (cmd === "update") {
    // Replace the steps of an existing planned workout in place (same event id; no second event is created).
    if (!a1 || !a2 || !a3) { console.error("usage: node push-plan.js update <athlete> <eventId> <workout.txt>"); process.exit(1); }
    const ath = resolveAthlete(a1);
    const file = splitPlanLine(fs.readFileSync(a3, "utf8"));
    const metres = metreLikeSteps(file.description);
  if (metres.length) {
    console.error(`NOT sent: "m" means minutes in Intervals.icu; write metres as km (200m -> 0.2km). On:\n  ${metres.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  const untyped = untypedSteps(file.description);
    if (untyped.length) {
      console.error(`NOT sent: every step needs a Garmin step type (see CLAUDE.md). Missing on:\n  ${untyped.join("\n  ")}`);
      process.exitCode = 1;
      return;
    }
    const old = await call(ath.key, "GET", `/athlete/${ath.id}/events/${a2}`);
    if (old.category !== "WORKOUT") { console.error(`Event ${a2} is not a planned workout (${old.category}); not changed.`); process.exitCode = 1; return; }
    const body = { description: file.description };
    if (file.name) body.name = file.name;
    console.log(`Updating event ${a2} (${old.start_date_local}) for athlete ${ath.label} in place...`);
    const upd = await call(ath.key, "PUT", `/athlete/${ath.id}/events/${a2}`, body);
    console.log(`OK. Event id ${upd.id}: "${upd.name}"`);
    report(upd);
    if (file.planText) await saveToDashboard(ath, String(old.start_date_local).slice(0, 10), file.planText);
    return;
  }

  const ath = resolveAthlete(a1 || "0");
  const day = a2 || tomorrow();

  if (cmd === "push" && !(a1 && a2 && a3)) { console.error("usage: node push-plan.js push <athlete> <YYYY-MM-DD> <workout.txt>"); process.exit(1); }

  if (cmd === "list") {
    const evs = await call(ath.key, "GET", `/athlete/${ath.id}/events?oldest=${day}&newest=${day}`);
    if (!evs.length) console.log(`No events on ${day}.`);
    for (const e of evs) console.log(`${e.id}  ${e.category}  ${e.type || ""}  ${e.name}`);
    return;
  }

  if (cmd !== "test" && cmd !== "push") { console.error(`Unknown command "${cmd}".`); process.exit(1); }

  const file = a3 ? splitPlanLine(fs.readFileSync(a3, "utf8")) : { planText: null, description: WORKOUT_TEXT };
  const metres = metreLikeSteps(file.description);
  if (metres.length) {
    console.error(`NOT sent: "m" means minutes in Intervals.icu; write metres as km (200m -> 0.2km). On:\n  ${metres.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  const untyped = untypedSteps(file.description);
  if (untyped.length) {
    console.error(`NOT sent: every step needs a Garmin step type (intensity=warmup|active|recovery|rest|cooldown, see CLAUDE.md). Missing on:\n  ${untyped.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  const event = {
    category: "WORKOUT",
    type: "Run",
    start_date_local: `${day}T00:00:00`,
    name: cmd === "push" ? file.name || path.basename(a3, path.extname(a3)).replace(/^\d{4}-\d{2}-\d{2}[ _-]*/, "").replace(/[-_]+/g, " ") : `${TAG} ${a3 ? path.basename(a3, path.extname(a3)) : WORKOUT_NAME}`,
    description: file.description,
  };
  console.log(`Creating a planned run on ${day} for athlete ${ath.label}...`);
  const created = await call(ath.key, "POST", `/athlete/${ath.id}/events`, event);
  console.log(`OK. Event id ${created.id}: "${created.name}"`);
  report(created);
  console.log(`Undo: node push-plan.js delete ${a1 || "0"} ${created.id}`);
  if (cmd === "push") await saveToDashboard(ath, day, file.planText || created.name);
}

module.exports = { splitPlanLine, planRow, untypedSteps, metreLikeSteps };

if (require.main === module) main().catch(e => {
  console.error(e.message);
  if (e.body) console.error(e.body);
  if (e.status === 403) console.error("403: this key cannot write to that athlete's calendar (coach write access missing?).");
  process.exitCode = 1; // not process.exit(): on Windows that can trip a libuv assertion while fetch's socket closes
});
