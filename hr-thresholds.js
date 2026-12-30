// Monthly heart-rate thresholds per runner, from the second-by-second streams the sync already stores
// (activity_details.streams: timeInSeconds, heartrate, distanceInMeters). One fixed formula, the same every month:
//
//  * Anaerobic threshold (LTHR): the highest 20-minute average heart rate in any run of the month (Friel's field
//    test: the average of the last 20 minutes of a 30-minute all-out effort). Windows with gaps or missing heart
//    rate don't count, and a value above the runner's max HR (when known) is treated as a sensor error.
//  * Aerobic threshold (AeT): the highest average heart rate of a steady run of 40+ minutes whose pace-to-heart-rate
//    ratio held (aerobic decoupling under 5 % between the two halves, after a 10-minute warm-up; one even pace,
//    5-minute stretches within 8 % of each other), below 95 % of
//    LTHR. If the month has no such run: LTHR - 10 %, marked as an estimate.
//  * Pace at each threshold: from all steady 5-minute stretches of the month, speed against heart rate (a straight
//    line), read at the threshold's heart rate. The pace is what moves with fitness; the heart rate barely does.
//  * Fewer than MIN_RUNS runs with heart rate in a month: no numbers ("not enough data"), never a guess.
const MIN_RUNS = 4;
const WINDOW_S = 20 * 60, WARMUP_S = 10 * 60, STEADY_MIN_S = 40 * 60, SEGMENT_S = 5 * 60;
const MAX_GAP_S = 30, DECOUPLING_MAX = 5, AET_CAP = 0.95, AET_ESTIMATE = 0.9;

const validHr = h => typeof h === "number" && h >= 70 && h <= 225;

// Aligned samples with a heart rate and a time (distance kept when present), plus running totals so any
// stretch's mean heart rate is O(1): hrdt[k] = sum of hr*dt up to k, dt[k] = time counted, gaps[k] = gaps seen.
function samples(streams) {
  const t = streams?.timeInSeconds || [], hr = streams?.heartrate || [], d = streams?.distanceInMeters || [];
  const s = [];
  for (let i = 0; i < t.length; i++) if (typeof t[i] === "number" && validHr(hr[i])) s.push({ t: t[i], hr: hr[i], d: typeof d[i] === "number" ? d[i] : null });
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
  if (s.length < 2 || s[0].d == null) return [];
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
  if (s.length < 2 || s[0].d == null || s[s.length - 1].t - s[0].t < STEADY_MIN_S) return null;
  const i0 = at(s, s[0].t + WARMUP_S), last = s.length - 1;
  const mid = at(s, (s[i0].t + s[last].t) / 2);
  const a = stretch(s, i0, mid), b = stretch(s, mid, last), all = stretch(s, i0, last);
  if (!a.speed || !b.speed || !a.hr || !b.hr) return null;
  const ef1 = a.speed / a.hr, ef2 = b.speed / b.hr;
  const segs = segments(streams, s);
  const steadyShare = segs.length * SEGMENT_S / Math.max(1, s[last].t - s[i0].t);
  // One pace for the whole run too (a tempo block between easy parts is even within each stretch, not across them).
  const mean = segs.reduce((x, g) => x + g.speed, 0) / Math.max(1, segs.length);
  const cv = segs.length ? Math.sqrt(segs.reduce((x, g) => x + (g.speed - mean) ** 2, 0) / segs.length) / mean : 1;
  return { pct: (ef1 - ef2) / ef1 * 100, hr: all.hr, speed: all.speed, steady: steadyShare >= 0.7 && cv <= 0.08 };
}

// Least-squares line speed = a + b * hr over the month's steady stretches.
function fitSpeed(segs) {
  if (segs.length < 12) return null;
  const n = segs.length, mx = segs.reduce((x, s) => x + s.hr, 0) / n, my = segs.reduce((x, s) => x + s.speed, 0) / n;
  let sxy = 0, sxx = 0;
  for (const s of segs) { sxy += (s.hr - mx) * (s.speed - my); sxx += (s.hr - mx) ** 2; }
  if (!sxx) return null;
  const b = sxy / sxx;
  if (b <= 0) return null; // faster at a lower heart rate across the month: no usable relation
  return hr => my + b * (hr - mx);
}

const paceOf = speed => (speed && speed > 0 ? Math.round(1000 / speed) : null); // sec per km

// runs: [{ streams }] of one runner in one month. maxHR: the runner's max HR from Intervals.icu, when known.
function monthThresholds(runs, { maxHR = null } = {}) {
  const withHr = runs.filter(r => samples(r.streams).length >= 60);
  if (withHr.length < MIN_RUNS) return { runs: withHr.length, enough: false };
  const ceiling = maxHR || 210;
  let lt = null;
  for (const r of withHr) {
    const b = best20(r.streams);
    if (b && b.hr <= ceiling && (!lt || b.hr > lt.hr)) lt = b;
  }
  if (!lt) return { runs: withHr.length, enough: false };
  let aet = null;
  for (const r of withHr) {
    const d = decoupling(r.streams);
    if (d && d.steady && d.pct < DECOUPLING_MAX && d.hr < lt.hr * AET_CAP && (!aet || d.hr > aet.hr)) aet = d;
  }
  const line = fitSpeed(withHr.flatMap(r => segments(r.streams)));
  const lthr = Math.round(lt.hr);
  const aetHr = aet ? Math.round(aet.hr) : Math.round(lt.hr * AET_ESTIMATE);
  return {
    runs: withHr.length, enough: true,
    lthr, lthrPace: paceOf(line ? line(lthr) : lt.speed),
    aet: aetHr, aetPace: paceOf(line ? line(aetHr) : aet?.speed), aetMethod: aet ? "decoupling" : "estimate",
  };
}

// The two most recent months that have ended, in Israel time: ["YYYY-MM-01" (last month), "YYYY-MM-01" (the one before)].
function completedMonths(now = new Date()) {
  const [y, m] = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit" })
    .format(now).split("-").map(Number);
  const back = k => { const d = new Date(Date.UTC(y, m - 1 - k, 1)); return d.toISOString().slice(0, 10); };
  return [back(1), back(2)];
}
// Epoch-second range [start, end) of a month in Israel time (a run belongs to the month it started in, locally).
function monthRange(monthStart) {
  const [y, m] = monthStart.split("-").map(Number);
  const israelMidnight = (yy, mm) => {
    const guess = Date.UTC(yy, mm - 1, 1);
    const off = new Date(guess).toLocaleString("en-US", { timeZone: "Asia/Jerusalem", hour12: false, hour: "2-digit" });
    return Math.floor(guess / 1000) - (Number(off) % 24) * 3600; // Israel is ahead of UTC: midnight there is the evening before
  };
  return [israelMidnight(y, m), israelMidnight(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1)];
}

module.exports = { monthThresholds, best20, decoupling, segments, completedMonths, monthRange, MIN_RUNS };

// ---------- Sync step (fetch-data.js): compute and save the two completed months for every runner ----------
// A month is computed again while runs can still arrive late (until 7 days after it ended) or when its number of
// runs in Supabase changed; after that the saved row stands, so the sync doesn't re-read every stream each time.
// Runner ids and numbers stay out of the log (the CI log is public): it prints counts only.
const LATE_DAYS = 7;
async function saveThresholds(ownerIds, { now = new Date(), maxHrOf = () => null } = {}) {
  const { rest } = require("./records");
  const months = completedMonths(now);
  const saved = await rest("GET", `hr_thresholds?select=ownerId,month,activityCount,updatedAt&month=in.(${months.join(",")})`);
  const savedAt = Object.fromEntries(saved.map(r => [`${r.ownerId}|${r.month}`, r]));
  let computed = 0, kept = 0;
  for (const ownerId of ownerIds) for (const month of months) {
    const [from, to] = monthRange(month);
    const acts = await rest("GET", `activities?select=activityId&ownerId=eq.${encodeURIComponent(ownerId)}` +
      `&startTimeInSeconds=gte.${from}&startTimeInSeconds=lt.${to}&or=(hidden.is.null,hidden.eq.false)`);
    const prev = savedAt[`${ownerId}|${month}`];
    const settled = prev && new Date(prev.updatedAt).getTime() / 1000 > to + LATE_DAYS * 86400;
    if (prev && settled && prev.activityCount === acts.length) { kept++; continue; }
    const runs = [];
    for (let i = 0; i < acts.length; i += 25) {
      const ids = acts.slice(i, i + 25).map(a => `"${String(a.activityId).replace(/"/g, "")}"`).join(",");
      const rows = await rest("GET", `activity_details?select=t:streams->timeInSeconds,hr:streams->heartrate,d:streams->distanceInMeters&activityId=in.(${ids})`);
      for (const r of rows) runs.push({ streams: { timeInSeconds: r.t || [], heartrate: r.hr || [], distanceInMeters: r.d || [] } });
    }
    const m = monthThresholds(runs, { maxHR: maxHrOf(ownerId) });
    await rest("POST", "hr_thresholds?on_conflict=ownerId,month", {
      body: [{
        ownerId, month, activityCount: acts.length, runs: m.runs,
        lthr: m.lthr ?? null, lthrPace: m.lthrPace ?? null, aet: m.aet ?? null, aetPace: m.aetPace ?? null,
        aetMethod: m.aetMethod ?? null, updatedAt: new Date().toISOString(),
      }],
      prefer: "resolution=merge-duplicates,return=minimal",
    });
    computed++;
  }
  console.log(`Heart-rate thresholds: ${computed} runner-month(s) computed, ${kept} unchanged.`);
}

module.exports.saveThresholds = saveThresholds;
