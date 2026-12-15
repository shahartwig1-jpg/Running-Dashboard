/*
 * Write test: can we PUSH a planned workout into a runner's Intervals.icu calendar
 * (and from there to their watch), not only read from it?
 *
 *   node push-plan.js test [athleteId] [YYYY-MM-DD] [workout.txt]
 *                                     create one planned run (default: me, tomorrow, the workout below)
 *   node push-plan.js list [athleteId] [YYYY-MM-DD]   show the planned events on that day
 *   node push-plan.js show <athleteId> <eventId>      print the steps Intervals parsed (what the watch gets)
 *   node push-plan.js delete <athleteId> <eventId>    remove an event this script created
 *
 * athleteId "0" means the owner of the API key. A teammate's real id from config.json (e.g. i123456 is only a placeholder) tests coach write access.
 * Uses the same key as fetch-data.js (INTERVALS_API_KEY env var, key.txt, or a roster apiKey).
 */

const fs = require("fs");
const path = require("path");

const BASE = "https://intervals.icu/api/v1";
const TAG = "[dashboard push test]"; // marks what this script created, so it is easy to spot and delete

function loadKey(athleteId) {
  if (process.env.INTERVALS_API_KEY) return process.env.INTERVALS_API_KEY;
  const keyPath = path.join(__dirname, "key.txt");
  if (fs.existsSync(keyPath)) {
    const k = fs.readFileSync(keyPath, "utf8").trim();
    if (k) {
      // A teammate may have their own key in config.json; prefer it for their calendar.
      const cfgPath = path.join(__dirname, "config.json");
      if (athleteId !== "0" && fs.existsSync(cfgPath)) {
        try {
          const row = (JSON.parse(fs.readFileSync(cfgPath, "utf8")).athletes || []).find(a => a.id === athleteId);
          if (row && row.apiKey) return row.apiKey;
        } catch (e) { /* fall back to the coach key */ }
      }
      return k;
    }
  }
  console.error("No API key: set INTERVALS_API_KEY or put it in key.txt.");
  process.exit(1);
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
  "- 15m 5:50-6:20/km Pace",
  "",
  "Main set 5x",
  "- 1km 4:20-4:30/km Pace",
  "- 2m 6:30-7:30/km Pace",
  "",
  "Cooldown",
  "- 10m 5:50-6:30/km Pace",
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
    const role = st.warmup ? "warm-up " : st.cooldown ? "cool-down " : "";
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

async function main() {
  const [cmd = "test", a1, a2, a3] = process.argv.slice(2);

  if (cmd === "delete") {
    if (!a1 || !a2) { console.error("usage: node push-plan.js delete <athleteId> <eventId>"); process.exit(1); }
    await call(loadKey(a1), "DELETE", `/athlete/${a1}/events/${a2}`);
    console.log(`Deleted event ${a2} from athlete ${a1}.`);
    return;
  }

  if (cmd === "show") {
    if (!a1 || !a2) { console.error("usage: node push-plan.js show <athleteId> <eventId>"); process.exit(1); }
    const ev = await call(loadKey(a1), "GET", `/athlete/${a1}/events/${a2}`);
    console.log(`${ev.id}  ${ev.start_date_local}  ${ev.name}`);
    report(ev);
    return;
  }

  const athleteId = a1 || "0";
  const day = a2 || tomorrow();
  const key = loadKey(athleteId);

  if (cmd === "list") {
    const evs = await call(key, "GET", `/athlete/${athleteId}/events?oldest=${day}&newest=${day}`);
    if (!evs.length) console.log(`No events on ${day}.`);
    for (const e of evs) console.log(`${e.id}  ${e.category}  ${e.type || ""}  ${e.name}`);
    return;
  }

  if (cmd !== "test") { console.error(`Unknown command "${cmd}".`); process.exit(1); }

  const event = {
    category: "WORKOUT",
    type: "Run",
    start_date_local: `${day}T00:00:00`,
    name: `${TAG} ${a3 ? path.basename(a3, path.extname(a3)) : WORKOUT_NAME}`,
    description: a3 ? fs.readFileSync(a3, "utf8") : WORKOUT_TEXT,
  };
  console.log(`Creating a planned run on ${day} for athlete ${athleteId}...`);
  const created = await call(key, "POST", `/athlete/${athleteId}/events`, event);
  console.log(`OK. Event id ${created.id}: "${created.name}"`);
  report(created);
  console.log(`Undo: node push-plan.js delete ${athleteId} ${created.id}`);
}

main().catch(e => {
  console.error(e.message);
  if (e.body) console.error(e.body);
  if (e.status === 403) console.error("403: this key cannot write to that athlete's calendar (coach write access missing?).");
  process.exitCode = 1; // not process.exit(): on Windows that can trip a libuv assertion while fetch's socket closes
});
