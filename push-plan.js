/*
 * Write test: can we PUSH a planned workout into a runner's Intervals.icu calendar
 * (and from there to their watch), not only read from it?
 *
 *   node push-plan.js test [athleteId] [YYYY-MM-DD]   create one planned run (default: me, tomorrow)
 *   node push-plan.js list [athleteId] [YYYY-MM-DD]   show the planned events on that day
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

// Intervals.icu workout text: each "- " line is a step. Its parser turns this into a
// structured workout (warmup / reps / cooldown) that can be sent to the watch.
const WORKOUT_TEXT = [
  "Warmup",
  "- 10m Z2 Pace",
  "",
  "Main set 4x",
  "- 1km Z4 Pace",
  "- 2m Z1 Pace",
  "",
  "Cooldown",
  "- 10m Z2 Pace",
].join("\n");

async function main() {
  const [cmd = "test", a1, a2] = process.argv.slice(2);

  if (cmd === "delete") {
    if (!a1 || !a2) { console.error("usage: node push-plan.js delete <athleteId> <eventId>"); process.exit(1); }
    await call(loadKey(a1), "DELETE", `/athlete/${a1}/events/${a2}`);
    console.log(`Deleted event ${a2} from athlete ${a1}.`);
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
    name: `${TAG} 4x1km`,
    description: WORKOUT_TEXT,
  };
  console.log(`Creating a planned run on ${day} for athlete ${athleteId}...`);
  const created = await call(key, "POST", `/athlete/${athleteId}/events`, event);
  console.log(`OK. Event id ${created.id}: "${created.name}"`);
  const steps = created.workout_doc && created.workout_doc.steps;
  console.log(steps ? `Parsed as a structured workout with ${steps.length} top-level steps.`
                    : "Not parsed into steps (check the description format in Intervals).");
  console.log(`Undo: node push-plan.js delete ${athleteId} ${created.id}`);
}

main().catch(e => {
  console.error(e.message);
  if (e.body) console.error(e.body);
  if (e.status === 403) console.error("403: this key cannot write to that athlete's calendar (coach write access missing?).");
  process.exitCode = 1; // not process.exit(): on Windows that can trip a libuv assertion while fetch's socket closes
});
