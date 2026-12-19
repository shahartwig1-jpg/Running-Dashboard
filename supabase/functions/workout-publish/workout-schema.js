// Structured running workouts: the canonical draft the workout builder edits, and the
// deterministic conversion of that draft to Intervals.icu workout text (what the watch gets).
//
// The model (A1) and the coach's manual edits both produce this same shape; nothing that
// writes to Intervals.icu ever takes model text directly. Shared by the page (index.html),
// the tests, and the workout-publish Edge Function (which keeps an identical copy: see
// supabase/functions/workout-publish/ and test/workout-schema.test.js).
//
// Item:   { uid, date: "YYYY-MM-DD", title, steps: [Step | Repeat] }
// Step:   { kind: "step", role: "warmup"|"work"|"recovery"|"walk"|"steady"|"cooldown",
//           length: { type: "time", seconds } | { type: "distance", meters } | { type: "open" },
//           target: { type: "pace", min, max } (seconds per km, min = faster) | { type: "open" } }
// Repeat: { kind: "repeat", reps, steps: [Step] }   (one level, as Intervals.icu shows it)
//
// "open" target = no target sent to the watch (an easy part with no pace given); it is never
// turned into an invented pace. "open" length (until the lap button) is kept in the shape but
// blocked by validation until its Intervals.icu text is verified.
(function (root) {
  "use strict";

  // "walk" only when the workout says walk. Intervals.icu has no Garmin Walk step, so it goes out as a
  // Recover step labelled "Walk" (owner's choice, 2026-12-19; not yet checked on the watch).
  const ROLES = ["warmup", "work", "recovery", "walk", "steady", "cooldown"];
  const LIMITS = {
    seconds: [5, 6 * 3600],      // a step from 5 s to 6 h
    meters: [50, 100000],        // 50 m to 100 km
    reps: [1, 50],
    pace: [120, 900],            // 2:00 to 15:00 per km
    stepsPerItem: 60,            // after expanding nothing: steps + repeat groups at the top level
    titleLength: 80,
  };
  const YMD = /^\d{4}-\d{2}-\d{2}$/;

  const isInt = v => Number.isInteger(v);
  const inRange = (v, [lo, hi]) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
  const validDate = d => {
    if (typeof d !== "string" || !YMD.test(d)) return false;
    const [y, m, day] = d.split("-").map(Number);
    const t = new Date(Date.UTC(y, m - 1, day));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
  };

  // ---------- validation ----------

  // -> array of { path, message }; empty = valid. Every value the serializer uses is checked here.
  function validateStep(s, path, errors) {
    if (!s || typeof s !== "object" || s.kind !== "step") { errors.push({ path, message: "not a step" }); return; }
    if (!ROLES.includes(s.role)) errors.push({ path: path + ".role", message: "unknown step type" });
    const L = s.length || {};
    if (L.type === "time") {
      if (!isInt(L.seconds) || !inRange(L.seconds, LIMITS.seconds)) errors.push({ path: path + ".length", message: "time must be 5 s to 6 h" });
    } else if (L.type === "distance") {
      if (!isInt(L.meters) || !inRange(L.meters, LIMITS.meters)) errors.push({ path: path + ".length", message: "distance must be 50 m to 100 km" });
    } else if (L.type === "open") {
      // Intervals.icu's text for "until the lap button" is not verified yet: block rather than guess.
      errors.push({ path: path + ".length", message: "steps until the lap button are not supported yet: give a time or distance" });
    } else {
      errors.push({ path: path + ".length", message: "length must be a time or a distance" });
    }
    const T = s.target || {};
    if (T.type === "pace") {
      if (!isInt(T.min) || !isInt(T.max) || !inRange(T.min, LIMITS.pace) || !inRange(T.max, LIMITS.pace)) {
        errors.push({ path: path + ".target", message: "pace must be between 2:00 and 15:00 per km" });
      } else if (T.min > T.max) {
        errors.push({ path: path + ".target", message: "pace range is reversed (faster pace first)" });
      }
    } else if (T.type !== "open") {
      errors.push({ path: path + ".target", message: "target must be pace or open" });
    }
    if (T.type === "open" && (s.role === "work" || s.role === "steady")) {
      // Legal (an easy part with no pace given), but a work step with no target is usually a gap: show it.
      errors.push({ path: path + ".target", message: "no target pace: the watch will show no pace for this step", soft: true });
    }
  }

  function validateItem(item) {
    const errors = [];
    if (!item || typeof item !== "object") return [{ path: "", message: "no workout" }];
    if (typeof item.uid !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(item.uid)) errors.push({ path: "uid", message: "missing id" });
    if (!validDate(item.date)) errors.push({ path: "date", message: "pick a valid date" });
    if (typeof item.title !== "string" || !item.title.trim()) errors.push({ path: "title", message: "give the workout a name" });
    else if (item.title.length > LIMITS.titleLength) errors.push({ path: "title", message: `name is longer than ${LIMITS.titleLength} characters` });
    if (!Array.isArray(item.steps) || !item.steps.length) { errors.push({ path: "steps", message: "add at least one step" }); return errors; }
    if (item.steps.length > LIMITS.stepsPerItem) errors.push({ path: "steps", message: "too many steps" });
    item.steps.forEach((s, i) => {
      const p = `steps.${i}`;
      if (s && s.kind === "repeat") {
        if (!isInt(s.reps) || !inRange(s.reps, LIMITS.reps)) errors.push({ path: p + ".reps", message: "repeats must be 1 to 50" });
        if (!Array.isArray(s.steps) || !s.steps.length) errors.push({ path: p + ".steps", message: "a repeat needs at least one step" });
        else s.steps.forEach((c, j) => validateStep(c, `${p}.steps.${j}`, errors));
      } else {
        validateStep(s, p, errors);
      }
    });
    return errors;
  }
  // Soft errors are warnings: shown, but they don't block sending.
  const blockingErrors = item => validateItem(item).filter(e => !e.soft);

  // ---------- totals ----------

  const midPace = T => T && T.type === "pace" ? (T.min + T.max) / 2 : null;

  // Known = measured by the step itself; estimated = derived from its pace target; unknown = open
  // steps (or distance/time with no pace to convert). Never mixes the three silently.
  function totals(item) {
    const t = { seconds: 0, meters: 0, estSeconds: 0, estMeters: 0, openSteps: 0, timeUnknown: false, distanceUnknown: false };
    const add = (s, n) => {
      const L = s.length, p = midPace(s.target);
      if (L.type === "time") {
        t.seconds += n * L.seconds;
        if (p) t.estMeters += n * L.seconds / p * 1000; else t.distanceUnknown = true;
      } else if (L.type === "distance") {
        t.meters += n * L.meters;
        if (p) t.estSeconds += n * L.meters / 1000 * p; else t.timeUnknown = true;
      } else {
        t.openSteps += n; t.timeUnknown = true; t.distanceUnknown = true;
      }
    };
    for (const s of item.steps || []) {
      if (s.kind === "repeat") for (const c of s.steps || []) add(c, s.reps);
      else add(s, 1);
    }
    t.estSeconds = Math.round(t.estSeconds);
    t.estMeters = Math.round(t.estMeters);
    return t;
  }

  // ---------- formatting ----------

  const pad2 = n => String(n).padStart(2, "0");
  // 754 -> "12:34"; 3725 -> "1:02:05"
  function fmtClock(sec) {
    sec = Math.round(sec);
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
  }
  const fmtPace = sec => `${Math.floor(sec / 60)}:${pad2(sec % 60)}`;
  // "4:30" or "4:30/km" -> 270; null when it is not a pace
  function parsePace(text) {
    const m = String(text || "").trim().match(/^(\d{1,2}):([0-5]\d)(?:\s*\/\s*km)?$/i);
    return m ? +m[1] * 60 + +m[2] : null;
  }
  const fmtKm = meters => `${+(meters / 1000).toFixed(3)}`; // 400 -> "0.4", 12000 -> "12"

  // Intervals.icu duration: "m" means MINUTES there, so distances are always written in km.
  function intervalsLength(L) {
    if (L.type === "time") {
      const m = Math.floor(L.seconds / 60), s = L.seconds % 60;
      return m && s ? `${m}m${s}s` : m ? `${m}m` : `${s}s`;
    }
    if (L.type === "distance") return `${fmtKm(L.meters)}km`;
    throw new Error("unsupported step length"); // validation blocks this before we get here
  }
  function intervalsTarget(T) {
    if (T.type !== "pace") return "";
    return T.min === T.max ? ` ${fmtPace(T.min)}/km Pace` : ` ${fmtPace(T.min)}-${fmtPace(T.max)}/km Pace`;
  }
  // Every step carries its Garmin step type explicitly (owner's rule, CLAUDE.md): without it Intervals.icu
  // sent easy minutes between reps to Garmin as plain work steps. work/steady -> Run, recovery -> Recover.
  const INTENSITY = { warmup: "warmup", work: "active", steady: "active", recovery: "recovery", walk: "recovery", cooldown: "cooldown" };
  const intervalsStep = s => `- ${s.role === "walk" ? "Walk " : ""}${intervalsLength(s.length)}${intervalsTarget(s.target)} intensity=${INTENSITY[s.role]}`;

  // The Intervals.icu workout text. Warm-up / cool-down steps go under "Warmup" / "Cooldown"
  // headings (that is what marks them as warm-up / cool-down steps on the watch), a repeat
  // group under "Nx", other steps under a "Main set" heading (every block that was verified live
  // had a heading line). Blocks are separated by a blank line.
  function toIntervalsText(item) {
    const errs = blockingErrors(item);
    if (errs.length) throw new Error("workout is not valid: " + errs.map(e => `${e.path} ${e.message}`).join("; "));
    const blocks = [];
    let plain = null; // consecutive ordinary steps share one block
    for (const s of item.steps) {
      if (s.kind === "repeat") {
        plain = null;
        blocks.push([`${s.reps}x`, ...s.steps.map(intervalsStep)]);
      } else if (s.role === "warmup" || s.role === "cooldown") {
        plain = null;
        blocks.push([s.role === "warmup" ? "Warmup" : "Cooldown", intervalsStep(s)]);
      } else {
        if (!plain) { plain = ["Main set"]; blocks.push(plain); }
        plain.push(intervalsStep(s));
      }
    }
    return blocks.map(b => b.join("\n")).join("\n\n") + "\n";
  }

  // A short line for the dashboard's plan (plan_history), e.g.
  // "WU 15:00 · 10:00 @4:27-4:33 · 2× (4:00 @4:12-4:18 + 1:00 easy) · CD 10:00"
  function planStep(s) {
    const L = s.length, T = s.target;
    const len = L.type === "time" ? fmtClock(L.seconds) : L.type === "distance" ? `${fmtKm(L.meters)} km` : "open";
    const tgt = T.type === "pace" ? (T.min === T.max ? ` @${fmtPace(T.min)}` : ` @${fmtPace(T.min)}-${fmtPace(T.max)}`)
      : s.role === "walk" ? " walk" : s.role === "recovery" || s.role === "steady" ? " easy" : "";
    const pre = s.role === "warmup" ? "WU " : s.role === "cooldown" ? "CD " : "";
    return pre + len + tgt;
  }
  function toPlanText(item) {
    const parts = item.steps.map(s => s.kind === "repeat"
      ? `${s.reps}× (${s.steps.map(planStep).join(" + ")})`
      : planStep(s));
    return `${item.title.trim()}: ${parts.join(" · ")}`;
  }

  // ---------- read-back from Intervals.icu ----------

  // Intervals.icu's parsed workout_doc -> the same step shapes, to check what the watch will get
  // against what was sent. Units seen in its responses: duration in seconds, distance in meters,
  // pace { start, end, units: "secs/km" } (start = faster). Anything else is reported, not guessed.
  function fromWorkoutDoc(doc) {
    const unknown = [];
    const conv = (st, path) => {
      const length = st.distance ? { type: "distance", meters: Math.round(st.distance) }
        : st.duration ? { type: "time", seconds: Math.round(st.duration) } : { type: "open" };
      let target = { type: "open" };
      if (st.pace) {
        if (st.pace.units === "secs/km" && Number.isFinite(st.pace.start)) {
          target = { type: "pace", min: Math.round(st.pace.start), max: Math.round(Number.isFinite(st.pace.end) ? st.pace.end : st.pace.start) };
        } else unknown.push(`${path}: pace in ${st.pace.units || "unknown units"}`);
      }
      if (st.hr || st.power) unknown.push(`${path}: ${st.hr ? "heart-rate" : "power"} target`);
      const role = st.warmup || st.intensity === "warmup" ? "warmup" : st.cooldown || st.intensity === "cooldown" ? "cooldown"
        : st.intensity === "recovery" ? "recovery" : st.intensity === "rest" ? "rest" : null;
      return { kind: "step", role, length, target };
    };
    const steps = (doc && doc.steps || []).map((st, i) => st.reps && st.steps
      ? { kind: "repeat", reps: st.reps, steps: st.steps.map((c, j) => conv(c, `steps.${i}.${j}`)) }
      : conv(st, `steps.${i}`));
    return { steps, unknown };
  }

  // Differences between a draft and Intervals' read-back, including the Garmin step type: warm-up,
  // cool-down and recovery are compared; work and steady are both a plain "Run" step. [] = the watch gets what was sent.
  function compareWithDoc(item, doc) {
    const back = fromWorkoutDoc(doc);
    const diffs = back.unknown.map(u => `unsupported in read-back: ${u}`);
    // Field by field, never by JSON text: a draft read back from the database (jsonb) has its keys in
    // another order than the read-back, and that must not count as a difference.
    const lenKey = L => !L ? "none" : L.type === "time" ? `time ${L.seconds}` : L.type === "distance" ? `distance ${L.meters}` : L.type === "open" ? "open" : `unknown ${L.type}`;
    const tgtKey = T => !T ? "none" : T.type === "pace" ? `pace ${T.min}-${T.max}` : T.type === "open" ? "open" : `unknown ${T.type}`;
    const same = (a, b, path) => {
      const ar = a.role === "walk" ? "recovery" : a.role === "warmup" || a.role === "cooldown" || a.role === "recovery" ? a.role : null;
      if (ar !== b.role) diffs.push(`${path}: step type ${ar || "plain"} came back as ${b.role || "plain"}`);
      if (lenKey(a.length) !== lenKey(b.length)) diffs.push(`${path}: length ${lenKey(a.length)} came back as ${lenKey(b.length)}`);
      if (tgtKey(a.target) !== tgtKey(b.target)) diffs.push(`${path}: target ${tgtKey(a.target)} came back as ${tgtKey(b.target)}`);
    };
    if (back.steps.length !== item.steps.length) diffs.push(`step count ${item.steps.length} came back as ${back.steps.length}`);
    item.steps.forEach((s, i) => {
      const b = back.steps[i];
      if (!b) return;
      if (s.kind === "repeat") {
        if (b.kind !== "repeat") { diffs.push(`steps.${i}: repeat came back as a single step`); return; }
        if (s.reps !== b.reps) diffs.push(`steps.${i}: ${s.reps} repeats came back as ${b.reps}`);
        if (s.steps.length !== b.steps.length) diffs.push(`steps.${i}: ${s.steps.length} steps in the repeat came back as ${b.steps.length}`);
        s.steps.forEach((c, j) => b.steps[j] && same(c, b.steps[j], `steps.${i}.${j}`));
      } else if (b.kind === "repeat") diffs.push(`steps.${i}: single step came back as a repeat`);
      else same(s, b, `steps.${i}`);
    });
    return diffs;
  }

  // ---------- small helpers for editors ----------

  function newUid() {
    const c = root.crypto || (typeof require === "function" ? require("crypto").webcrypto : null);
    const b = new Uint8Array(12);
    c.getRandomValues(b);
    return "wb_" + [...b].map(x => x.toString(16).padStart(2, "0")).join("");
  }
  const newStep = (role = "work") => ({ kind: "step", role, length: { type: "time", seconds: role === "warmup" || role === "cooldown" ? 600 : 300 }, target: { type: "open" } });
  const newItem = (date, title = "") => ({ uid: newUid(), date, title, steps: [newStep("warmup"), newStep("work"), newStep("cooldown")] });

  const api = { ROLES, LIMITS, validateItem, blockingErrors, totals, toIntervalsText, toPlanText, fromWorkoutDoc, compareWithDoc,
    fmtClock, fmtPace, parsePace, newUid, newStep, newItem };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.WorkoutSchema = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
