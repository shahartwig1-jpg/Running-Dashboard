// Monthly heart-rate thresholds per runner, from the second-by-second streams the sync already stores
// (activity_details.streams: timeInSeconds, heartrate, distanceInMeters). One fixed formula, the same every month:
//
//  * Anaerobic (LTHR proxy): the highest 20-minute average heart rate in any run of the month. This is an observed
//    training value, not a validated LTHR and not Friel's test (the last 20 minutes of a 30-minute all-out effort).
//    Windows with gaps or missing heart rate don't count. With the runner's max HR known (from Intervals.icu), a
//    window above it is a sensor error, and the effort counts as hard enough only at HARD_SHARE of max HR or more;
//    below that, or with no max HR, the month is "low" confidence and is never compared with another month.
//    No max HR is ever assumed. The run's date is kept as the evidence.
//  * Aerobic (AeT proxy): the highest average heart rate of a steady run of 40+ minutes whose pace-to-heart-rate
//    ratio held (aerobic decoupling under 5 % between the two halves, after a 10-minute warm-up; one even pace,
//    5-minute stretches within 8 % of each other), below 92 % of the anaerobic value (a steady race is not aerobic). If the month has no such run:
//    90 % of the anaerobic value, a rough estimate ("estimate"), never compared with an observed month.
//  * Pace at each threshold: a straight line of speed against heart rate over the month's steady 5-minute stretches,
//    used only when it is sound (FIT_MIN_SEGS stretches from FIT_MIN_RUNS different runs, a heart-rate spread of
//    FIT_MIN_SPREAD bpm, R² of FIT_MIN_R2 or more, rising speed with heart rate) and only inside the heart-rate range
//    actually run: never extrapolated. These are provisional pilot gates, not validated physiology. Otherwise the
//    pace of the selected effort itself ("observed"; for intervals that's an average, not a sustained pace), or none.
//  * Steady runs need clean data: time only moving forward, distance never going back, no recording gap over
//    MAX_GAP_S, and heart-rate drift within ±5 % (a large negative drift is as suspect as a positive one).
//  * The app shows the values side by side and makes no claim of improvement or decline: a pace at a slightly
//    different heart rate, on another course, in other weather or with another sensor isn't a like-for-like test.
//  * Fewer than MIN_RUNS runs with heart rate in a month: no numbers ("not enough data"), never a guess.
const MIN_RUNS = 4;
const WINDOW_S = 20 * 60, WARMUP_S = 10 * 60, STEADY_MIN_S = 40 * 60, SEGMENT_S = 5 * 60;
const MAX_GAP_S = 30, DECOUPLING_MAX = 5, AET_CAP = 0.92, AET_ESTIMATE = 0.9; // cap 0.95 -> 0.92 after a steady race-pace run read as aerobic in real data
// Pilot defaults (engineering gates, not validated physiology): see the header.
const HARD_SHARE = 0.88, FIT_MIN_SEGS = 12, FIT_MIN_RUNS = 3, FIT_MIN_SPREAD = 15, FIT_MIN_R2 = 0.3;
// Bump when the formula changes: every saved month is then computed again.
const FORMULA_VERSION = 3;

const validHr = h => typeof h === "number" && h >= 70 && h <= 225;

// Aligned samples with a heart rate and a time (distance kept when present), plus running totals so any
// stretch's mean heart rate is O(1): hrdt[k] = sum of hr*dt up to k, dt[k] = time counted, gaps[k] = gaps seen.
function samples(streams) {
  const t = streams?.timeInSeconds || [], hr = streams?.heartrate || [], d = streams?.distanceInMeters || [];
  const s = [];
  for (let i = 0; i < t.length; i++) if (Number.isFinite(t[i]) && validHr(hr[i])) s.push({ t: t[i], hr: hr[i], d: Number.isFinite(d[i]) ? d[i] : null });
  // Time must only go forward and distance must never go back; a stream that breaks either is unusable for pace.
  s.bad = s.some((x, k) => k > 0 && (x.t <= s[k - 1].t || (x.d != null && s[k - 1].d != null && x.d < s[k - 1].d)));
  s.hrdt = [0]; s.dt = [0]; s.gaps = [0];
  for (let k = 1; k < s.length; k++) {
    const dt = s[k].t - s[k - 1].t, gap = dt > MAX_GAP_S;
    s.hrdt.push(s.hrdt[k - 1] + (gap ? 0 : s[k].hr * dt));
    s.dt.push(s.dt[k - 1] + (gap ? 0 : dt));
    s.gaps.push(s.gaps[k - 1] + (gap ? 1 : 0));
  }
  return s;
}
// First sample index at or after time t (binary search), or -1.
function at(s, t) {
  let lo = 0, hi = s.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid].t < t) lo = mid + 1; else hi = mid; }
  return lo < s.length ? lo : -1;
}
// Mean heart rate (time-weighted), speed (m/s) and whether the stretch is continuous, for samples s[i..j].
function stretch(s, i, j) {
  const dur = s.dt[j] - s.dt[i], gap = s.gaps[j] - s.gaps[i] > 0;
  const dist = s[j].d != null && s[i].d != null ? s[j].d - s[i].d : null;
  const span = s[j].t - s[i].t;
  return { hr: dur ? (s.hrdt[j] - s.hrdt[i]) / dur : null, speed: dist != null && span > 0 ? dist / span : null, dur, span, gap };
}

// Highest 20-minute average heart rate in one run, with the pace over that window.
function best20(streams) {
  const s = samples(streams);
  let best = null;
  for (let i = 0, j = 0; i < s.length; i++) {
    while (j < s.length - 1 && s[j].t - s[i].t < WINDOW_S) j++;
    if (s[j].t - s[i].t < WINDOW_S) break;
    const w = stretch(s, i, j);
    if (w.gap || w.dur < WINDOW_S * 0.9 || w.hr == null) continue;
    if (!best || w.hr > best.hr) best = { hr: w.hr, speed: w.speed };
  }
  return best;
}

// Steady 5-minute stretches after the warm-up: [{ hr, speed }]; a stretch whose 1-minute speeds vary more than 8 %
// (intervals, stops) or that is slower than 1.5 m/s (walking) is left out.
function segments(streams, s = samples(streams)) {
  if (s.bad || s.length < 2 || s[0].d == null) return [];
  const t0 = s[0].t, out = [];
  for (let start = t0 + WARMUP_S; ; start += SEGMENT_S) {
    const i = at(s, start), j = at(s, start + SEGMENT_S);
    if (i < 0 || j < 0) break;
    const w = stretch(s, i, j);
    if (w.gap || w.hr == null || w.speed == null || w.speed < 1.5) continue;
    const mins = [];
    for (let m = 0; m < 5; m++) {
      const a = at(s, start + m * 60), b = at(s, start + (m + 1) * 60);
      if (a >= 0 && b > a) { const v = stretch(s, a, b).speed; if (v != null) mins.push(v); }
    }
    if (mins.length < 4) continue;
    const mean = mins.reduce((x, y) => x + y, 0) / mins.length;
    const sd = Math.sqrt(mins.reduce((x, y) => x + (y - mean) ** 2, 0) / mins.length);
    if (sd / mean <= 0.08) out.push({ hr: w.hr, speed: w.speed });
  }
  return out;
}

// One run's aerobic decoupling: halves after the warm-up, efficiency = speed / heart rate.
function decoupling(streams) {
  const s = samples(streams);
  if (s.bad || s.length < 2 || s[0].d == null || s[s.length - 1].t - s[0].t < STEADY_MIN_S) return null;
  const i0 = at(s, s[0].t + WARMUP_S), last = s.length - 1;
  const mid = at(s, (s[i0].t + s[last].t) / 2);
  const a = stretch(s, i0, mid), b = stretch(s, mid, last), all = stretch(s, i0, last);
  if (all.gap || !a.speed || !b.speed || !a.hr || !b.hr) return null; // a recording gap: not a measured steady run
  const ef1 = a.speed / a.hr, ef2 = b.speed / b.hr;
  const segs = segments(streams, s);
  const steadyShare = segs.length * SEGMENT_S / Math.max(1, s[last].t - s[i0].t);
  // One pace for the whole run too (a tempo block between easy parts is even within each stretch, not across them).
  const mean = segs.reduce((x, g) => x + g.speed, 0) / Math.max(1, segs.length);
  const cv = segs.length ? Math.sqrt(segs.reduce((x, g) => x + (g.speed - mean) ** 2, 0) / segs.length) / mean : 1;
  return { pct: (ef1 - ef2) / ef1 * 100, hr: all.hr, speed: all.speed, steady: steadyShare >= 0.7 && cv <= 0.08 };
}

// Least-squares line speed = a + b * hr over the month's steady stretches. Returns a reader that gives null outside
// the heart-rate range of those stretches, or null when the line isn't sound (see the header).
function fitSpeed(segs) {
  if (segs.length < FIT_MIN_SEGS || new Set(segs.map(g => g.run)).size < FIT_MIN_RUNS) return null;
  const hrs = segs.map(s => s.hr), lo = Math.min(...hrs), hi = Math.max(...hrs);
  if (hi - lo < FIT_MIN_SPREAD) return null;
  const n = segs.length, mx = hrs.reduce((x, h) => x + h, 0) / n, my = segs.reduce((x, s) => x + s.speed, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (const s of segs) { sxy += (s.hr - mx) * (s.speed - my); sxx += (s.hr - mx) ** 2; syy += (s.speed - my) ** 2; }
  if (!sxx || !syy) return null;
  const b = sxy / sxx, r2 = (sxy * sxy) / (sxx * syy);
  if (b <= 0 || r2 < FIT_MIN_R2) return null; // no usable relation between heart rate and speed this month
  const read = hr => (hr >= lo && hr <= hi ? my + b * (hr - mx) : null);
  read.range = [lo, hi]; read.r2 = r2;
  return read;
}

// Running only, by the dashboard's own rule (index.html sportOf): no type counts as a run, as there.
const isRun = type => /run/i.test(type || "Run");

const paceOf = speed => (speed && speed > 0 ? Math.round(1000 / speed) : null); // sec per km

// The day a run started, as the app shows it (startTimeInSeconds is the watch's local time written as UTC).
const dayOf = start => (typeof start === "number" ? new Date(start * 1000).toISOString().slice(0, 10) : null);

// runs: [{ streams, start }] of one runner in one month (start = startTimeInSeconds).
// maxHR: the runner's max HR from Intervals.icu, or null when unknown (then nothing is assumed).
function monthThresholds(runs, { maxHR = null } = {}) {
  const withHr = runs.filter(r => samples(r.streams).length >= 60);
  if (withHr.length < MIN_RUNS) return { runs: withHr.length, enough: false };
  let lt = null;
  for (const r of withHr) {
    const b = best20(r.streams);
    if (b && (!maxHR || b.hr <= maxHR) && (!lt || b.hr > lt.hr)) lt = { ...b, start: r.start };
  }
  if (!lt) return { runs: withHr.length, enough: false };
  const lthrReason = !maxHR ? "no_max_hr" : lt.hr < maxHR * HARD_SHARE ? "low_effort" : null;
  let aet = null;
  for (const r of withHr) {
    const d = decoupling(r.streams);
    if (d && d.steady && Math.abs(d.pct) < DECOUPLING_MAX && d.hr < lt.hr * AET_CAP && (!aet || d.hr > aet.hr)) aet = { ...d, start: r.start };
  }
  const line = fitSpeed(withHr.flatMap((r, k) => segments(r.streams).map(g => ({ ...g, run: k }))));
  const lthr = Math.round(lt.hr);
  const aetHr = aet ? Math.round(aet.hr) : Math.round(lt.hr * AET_ESTIMATE);
  // Pace: the line when it covers that heart rate, else what was actually run (an estimate has nothing observed).
  const pace = (hr, observed) => { const v = line && line(hr); return v ? { pace: paceOf(v), how: "fit" } : observed ? { pace: paceOf(observed), how: "observed" } : { pace: null, how: null }; };
  const lp = pace(lthr, lt.speed), ap = pace(aetHr, aet?.speed);
  return {
    runs: withHr.length, enough: true,
    lthr, lthrPace: lp.pace, lthrPaceMethod: lp.how, lthrDate: dayOf(lt.start),
    lthrConfidence: lthrReason ? "low" : "ok", lthrReason,
    aet: aetHr, aetPace: ap.pace, aetPaceMethod: ap.how, aetDate: aet ? dayOf(aet.start) : null,
    aetMethod: aet ? "decoupling" : "estimate",
    // The aerobic value leans on the anaerobic one (its 95 % cap, or the 90 % estimate), so it is no surer than it.
    aetConfidence: aet && !lthrReason ? "ok" : "low",
  };
}

// The two most recent months that have ended, in Israel time: ["YYYY-MM-01" (last month), "YYYY-MM-01" (the one before)].
function completedMonths(now = new Date()) {
  const [y, m] = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit" })
    .format(now).split("-").map(Number);
  const back = k => { const d = new Date(Date.UTC(y, m - 1 - k, 1)); return d.toISOString().slice(0, 10); };
  return [back(1), back(2)];
}
// Range [start, end) of a month in the stored start times. startTimeInSeconds is the watch's local wall-clock time
// written as if it were UTC (fetch-data.js), so a month is plain UTC midnight to UTC midnight in that field: a run
// at 23:00 local on Oct 31 is stored as Oct 31 23:00 "UTC" and belongs to October.
function monthRange(monthStart) {
  const [y, m] = monthStart.split("-").map(Number);
  return [Date.UTC(y, m - 1, 1) / 1000, Date.UTC(y, m, 1) / 1000];
}

module.exports = { monthThresholds, best20, decoupling, segments, fitSpeed, completedMonths, monthRange, isRun, MIN_RUNS, HARD_SHARE, FORMULA_VERSION };

// ---------- Sync step (fetch-data.js): compute and save the two completed months for every runner ----------
// Runs after the sync has stored the new runs' streams. A month is computed again whenever what it would be computed
// from changes: its key lists the formula version, the runner's max HR and every running activity of the month with
// its stored stream version (Intervals.icu's `analyzed` time, or "?" when no stream is stored yet). So a late
// stream, a re-analysed or edited run, a replaced run, a new max HR or a formula change all trigger a fresh
// calculation, and an unchanged month isn't re-read. Fetching missing or revised streams is fetch-data.js's job
// (detailsToFetch), which runs just before this.
// Runner ids and numbers stay out of the log (the CI log is public): it prints counts only.
async function saveThresholds(ownerIds, { now = new Date(), maxHrOf = () => null } = {}) {
  const { rest } = require("./records");
  const months = completedMonths(now);
  const saved = await rest("GET", `hr_thresholds?select=ownerId,month,sourceKey&month=in.(${months.join(",")})`);
  const keyOf = Object.fromEntries(saved.map(r => [`${r.ownerId}|${r.month}`, r.sourceKey]));
  let computed = 0, kept = 0;
  for (const ownerId of ownerIds) for (const month of months) {
    const [from, to] = monthRange(month);
    const acts = (await rest("GET", `activities?select=activityId,activityType,startTimeInSeconds&ownerId=eq.${encodeURIComponent(ownerId)}` +
      `&startTimeInSeconds=gte.${from}&startTimeInSeconds=lt.${to}&or=(hidden.is.null,hidden.eq.false)`)).filter(a => isRun(a.activityType));
    const inList = list => list.map(a => `"${String(a.activityId).replace(/"/g, "")}"`).join(",");
    const stored = new Map(); // activityId -> stored stream version ("" before versions were kept)
    for (let i = 0; i < acts.length; i += 100) {
      const rows = await rest("GET", `activity_details?select=activityId,rev:streams->>rev&streams=not.is.null&activityId=in.(${inList(acts.slice(i, i + 100))})`);
      for (const r of rows) stored.set(String(r.activityId), r.rev || "");
    }
    const maxHR = maxHrOf(ownerId) || null;
    const ids = acts.map(a => String(a.activityId)).sort();
    const sourceKey = `v${FORMULA_VERSION}|max${maxHR || "-"}|` + ids.map(id => id + (stored.has(id) ? "@" + stored.get(id) : "?")).join(",");
    if (keyOf[`${ownerId}|${month}`] === sourceKey) { kept++; continue; }
    const startOf = Object.fromEntries(acts.map(a => [String(a.activityId), a.startTimeInSeconds]));
    const withStreams = ids.filter(id => stored.has(id)), runs = [];
    for (let i = 0; i < withStreams.length; i += 25) {
      const rows = await rest("GET", `activity_details?select=activityId,t:streams->timeInSeconds,hr:streams->heartrate,d:streams->distanceInMeters&activityId=in.(${inList(withStreams.slice(i, i + 25).map(activityId => ({ activityId })))})`);
      for (const r of rows) runs.push({ start: startOf[String(r.activityId)], streams: { timeInSeconds: r.t || [], heartrate: r.hr || [], distanceInMeters: r.d || [] } });
    }
    const m = monthThresholds(runs, { maxHR });
    await rest("POST", "hr_thresholds?on_conflict=ownerId,month", {
      body: [{
        ownerId, month, activityCount: acts.length, runs: m.runs, sourceKey,
        lthr: m.lthr ?? null, lthrPace: m.lthrPace ?? null, aet: m.aet ?? null, aetPace: m.aetPace ?? null,
        aetMethod: m.aetMethod ?? null, lthrDate: m.lthrDate ?? null, aetDate: m.aetDate ?? null,
        lthrConfidence: m.lthrConfidence ?? null, lthrReason: m.lthrReason ?? null, aetConfidence: m.aetConfidence ?? null,
        lthrPaceMethod: m.lthrPaceMethod ?? null, aetPaceMethod: m.aetPaceMethod ?? null, updatedAt: new Date().toISOString(),
      }],
      prefer: "resolution=merge-duplicates,return=minimal",
    });
    computed++;
  }
  console.log(`Heart-rate thresholds: ${computed} runner-month(s) computed, ${kept} unchanged.`);
}

module.exports.saveThresholds = saveThresholds;
