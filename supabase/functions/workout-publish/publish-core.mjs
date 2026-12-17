// The workout-publish logic, with every outside call injected (db, intervals, auth helpers),
// so it runs the same in the Edge Function (index.ts) and in Node tests (test/workout-publish.test.js).
//
// One call publishes the selected items of ONE draft version for ONE athlete:
//   1. who: a logged-in coach who owns the draft; the athlete must have a server-side credential route;
//   2. what: the exact stored draft version; every selected item must validate;
//   3. preflight (request.preflight): read-only. Reports other workouts on those days and both
//      Garmin switches, so the review screen can show them before the coach confirms;
//   4. collisions: other workouts already on that day -> nothing is sent unless the coach chose
//      "add" (send anyway) or "skip" (leave those days out). Replace is deliberately not offered.
//      A workout whose earlier send is still unknown is never skipped: it is checked first;
//   5. one sender per workout: a publication row (unique item uid) holds the exact workout of
//      the attempt (payload) and a claim (token + expiry). Every send happens under a claim taken
//      with a compare-and-set, and every later write is conditional on still holding it, so two
//      calls can't both send, and a crashed or late call can't overwrite a newer result;
//   6. a workout that may have reached Intervals.icu is frozen: a retry must be the same workout.
//      If the draft changed meanwhile, the original is reconciled first, and the changes are not
//      sent under that uid (the page sends them as a new workout);
//   7. the Intervals.icu write and the plan_history write are recorded separately: the plan line
//      is added atomically, once per publication (wb_merge_plan_line), and repaired by a later
//      call without sending the workout again.
// Identity in Intervals.icu: the item uid is sent as the event's external_id. Verified live with the
// coach's API key (2026-12-16): external_id is kept exactly and returned by the day list, while the
// event's own "uid" is replaced by Intervals.icu's UUID (so upsertOnUid can't match ours and isn't used).
// An event is adopted as ours only when exactly one event on that day carries our external_id and it
// is a Run WORKOUT with the same date, name and structure (workout_doc, read by event id when the day
// list leaves it out) as what was sent. None, several, a difference or a structure that can't be read
// stay uncertain for a person to check, and the dashboard plan is not written.
// After an unknown outcome, nothing is ever sent again automatically: reconciling is read-only.

export const MAX_ITEMS_PER_CALL = 14;
const MISMATCH = "a workout with this id in Intervals.icu differs from what was sent (date, name, type or steps): check it in Intervals.icu; nothing was sent and the dashboard plan was not changed";
export const MAX_ATTEMPTS_PER_HOUR = 60;
export const CLAIM_SECONDS = 120;        // longer than every upstream timeout of one item
export const UNCERTAIN_HOLD_SECONDS = 60; // after an unknown outcome, wait before looking/sending again

const ok = body => ({ status: 200, body });
const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

// "Easy 12 km" on a day that already says "Rest" or nothing -> the new text; else both, once.
// (wb_merge_text in workout_builder.sql is the same rule; a test keeps them equal.)
export function mergePlanText(existing, added) {
  const cur = (existing || "").trim();
  if (!cur || /^(rest|off|מנוחה|-|—)$/i.test(cur)) return added;
  if (cur.includes(added)) return cur;
  return `${cur} + ${added}`;
}

// Stable JSON (sorted keys), to compare a stored payload with a draft item.
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}
export const snapshotOf = item => ({ date: item.date, title: item.title, steps: item.steps });
const hasPaceTarget = item => (item.steps || []).some(s => s.kind === "repeat" ? (s.steps || []).some(c => c.target && c.target.type === "pace") : s.target && s.target.type === "pace");
const sameWorkout = (payload, item) => canonical(payload) === canonical(snapshotOf(item));

export async function publish({ user, request, deps }) {
  const { db, intervals, isCoach, routeFor, WS, PD, newToken, now = () => new Date() } = deps;
  const later = s => new Date(now().getTime() + s * 1000).toISOString();

  // 1. who
  if (!user || !user.id || !user.email) return fail(401, "not logged in");
  if (!(await isCoach(user.email))) return fail(403, "only a coach can send workouts");
  const { draftId, version, itemUids, collision, preflight } = request || {};
  if (typeof draftId !== "string" || !Number.isInteger(version) || !Array.isArray(itemUids) || !itemUids.length || itemUids.some(u => typeof u !== "string"))
    return fail(400, "draftId, version and itemUids are required");
  if (new Set(itemUids).size !== itemUids.length) return fail(400, "each workout can be selected once");
  if (itemUids.length > MAX_ITEMS_PER_CALL) return fail(400, `at most ${MAX_ITEMS_PER_CALL} workouts per send`);
  if (collision !== undefined && collision !== "add" && collision !== "skip") return fail(400, "collision must be add or skip");

  const draft = await db.getDraft(draftId);
  if (!draft || draft.owner_user_id !== user.id) return fail(404, "draft not found");
  if (draft.version !== version) return fail(409, "the draft changed since you reviewed it: review it again", { code: "stale_version", version: draft.version });
  const route = routeFor(draft.athlete_id);
  if (!route) return fail(403, "this runner is not set up for sending workouts");
  const allUids = (draft.items || []).map(i => i && i.uid);
  if (new Set(allUids).size !== allUids.length) return fail(422, "the draft has two workouts with the same id");
  if (!preflight && (await db.countRecentAttempts(user.id, new Date(now().getTime() - 3600e3))) + itemUids.length > MAX_ATTEMPTS_PER_HOUR)
    return fail(429, "too many sends in the last hour: try again later");

  // 2. what
  const items = [];
  for (const uid of itemUids) {
    const item = (draft.items || []).find(i => i && i.uid === uid);
    if (!item) return fail(400, "a selected workout is not in this draft");
    const errors = WS.blockingErrors(item);
    if (errors.length) return fail(422, "a selected workout is not valid", { uid, errors });
    items.push(item);
  }

  // Earlier publications of these items (a retry, a second tap, or another tab).
  const prior = new Map();
  for (const item of items) {
    const p = await db.getPublication(item.uid);
    if (!p) continue;
    if (p.athlete_id !== draft.athlete_id || p.draft_id !== draft.id) return fail(409, "this workout was already sent from another draft", { uid: item.uid });
    if (p.credential_route !== route) return fail(409, "the runner's access changed since the last attempt: resolve it before sending again", { uid: item.uid });
    prior.set(item.uid, p);
  }
  // Nothing has reached Intervals.icu for these: only they take part in the collision check.
  const notSent = p => !p || p.status === "failed" || p.status === "skipped_conflict";

  // Garmin switches, before anything is sent: a warning only, never proof the watch gets it.
  let garmin = null;
  try {
    const a = await intervals.getAthlete(route, draft.athlete_id);
    garmin = { uploadWorkouts: a.icu_garmin_upload_workouts === true, training: a.icu_garmin_training === true };
  } catch { /* unknown */ }

  // 3./4. collisions (read-only)
  const conflicts = [];
  for (const item of items) {
    if (!notSent(prior.get(item.uid))) continue;
    const events = await intervals.listEvents(route, draft.athlete_id, item.date);
    const others = events.filter(e => e.category === "WORKOUT" && e.external_id !== item.uid);
    if (others.length) conflicts.push({ uid: item.uid, date: item.date, existing: others.map(e => e.name || "Workout") });
  }
  if (preflight) {
    // Threshold Pace (read-only): Intervals.icu drops pace targets on the way to Garmin Connect when
    // the runner's Run sport settings have none (verified 2026-12-17). Checked only for paced workouts.
    let thresholdPace = null;
    if (items.some(hasPaceTarget)) {
      thresholdPace = "unknown";
      try {
        const ss = await intervals.getSportSettings(route, draft.athlete_id);
        const run = (Array.isArray(ss) ? ss : []).find(x => (x.types || []).includes("Run"));
        if (run) thresholdPace = Number.isFinite(run.threshold_pace) && run.threshold_pace > 0 ? "set" : "missing";
      } catch { /* unknown */ }
    }
    return ok({
      preflight: true, garmin, conflicts, thresholdPace,
      items: items.map(i => { const p = prior.get(i.uid); return { uid: i.uid, status: p ? p.status : null, changed: !!p && !sameWorkout(p.payload, i) }; }),
    });
  }
  if (conflicts.length && !collision) return fail(409, "some days already have a workout", { code: "conflict", conflicts, garmin });
  const conflictUids = new Set(conflicts.map(c => c.uid));

  const results = [];
  for (const item of items) results.push(await publishOne(item));
  return ok({ results, garmin });

  // ---- one item --------------------------------------------------------------------------
  async function publishOne(item) {
    const uid = item.uid;
    const snap = snapshotOf(item);
    const result = { uid, date: item.date };
    const busy = p => ({ ...result, status: "in_progress", lastStatus: p ? p.status : null, error: "this workout is being sent by another tap or tab: check again in a minute" });
    // A row read after losing a race (insert or claim) may have been created by ANOTHER draft
    // with the same uid: never report on it or touch it unless it is bound to this draft,
    // this athlete and this credential route.
    const ours = row => !!row && row.draft_id === draft.id && row.athlete_id === draft.athlete_id && row.credential_route === route;
    const notOurs = () => ({ ...result, status: "failed", code: "other_draft", error: "this workout id is used by another draft: start it as a new workout" });
    const afterLostRace = other => !other ? busy(null) : !ours(other) ? notOurs() : other.status === "accepted" ? accepted(other, result, null) : busy(other);
    let p = prior.get(uid);

    if (p && p.status === "accepted") return accepted(p, result, null);

    // Skip: only for a workout that never reached Intervals.icu.
    if (conflictUids.has(uid) && collision === "skip") {
      const token = newToken();
      if (!p) {
        const ins = await db.insertPublication(pubRow(item, snap, "skipped_conflict", null, null));
        return ins ? { ...result, status: "skipped_conflict" } : afterLostRace(await db.getPublication(uid));
      }
      const c = await db.claimPublication(uid, token, later(CLAIM_SECONDS), now().toISOString());
      if (!c) return afterLostRace(await db.getPublication(uid));
      if (!ours(c)) { await db.updateClaimed(uid, token, release()); return notOurs(); }
      if (!notSent(c)) { await db.updateClaimed(uid, token, release()); return busy(c); } // changed under us: look again next time
      await db.updateClaimed(uid, token, { status: "skipped_conflict", payload: snap, day: item.date, draft_version: draft.version, ...release() });
      return { ...result, status: "skipped_conflict" };
    }

    // Take the claim (5).
    const token = newToken();
    if (!p) {
      p = await db.insertPublication(pubRow(item, snap, "pending", token, later(CLAIM_SECONDS)));
      if (!p) return afterLostRace(await db.getPublication(uid));
    } else {
      const c = await db.claimPublication(uid, token, later(CLAIM_SECONDS), now().toISOString());
      if (!c) return afterLostRace(await db.getPublication(uid));
      if (!ours(c)) { await db.updateClaimed(uid, token, release()); return notOurs(); }
      p = c;
    }

    const mayHaveReached = (p.status === "pending" || p.status === "uncertain") && (p.attempts || 0) > 0;
    const changed = !sameWorkout(p.payload, item);

    // 6. an earlier attempt may have reached Intervals.icu: look for its uid before anything else.
    if (mayHaveReached) {
      let events = null;
      try { events = await intervals.listEvents(route, draft.athlete_id, p.payload.date); } catch { /* unknown */ }
      if (!events) {
        await db.updateClaimed(uid, token, { status: "uncertain", ...hold() });
        return { ...result, status: "uncertain", error: "could not check Intervals.icu: try again in a minute" };
      }
      const mine = events.filter(e => e.external_id === uid);
      const keepUncertain = async (code, error, extra = {}) => {
        await db.updateClaimed(uid, token, { status: "uncertain", ...hold() });
        return { ...result, status: "uncertain", code, error, ...extra };
      };
      if (mine.length > 1) return keepUncertain("ambiguous", "more than one workout in Intervals.icu carries this id: check them in Intervals.icu; nothing was sent");
      let found = mine[0];
      if (found) {
        if (!matchesHeader(found, p.payload)) return keepUncertain("mismatch", MISMATCH);
        // The structure must be the one that was sent: read it by event id when the day list leaves it out.
        if (!found.workout_doc) {
          let full = null;
          try { full = await intervals.getEvent(route, draft.athlete_id, found.id); } catch { /* unknown */ }
          if (!full || String(full.id) !== String(found.id) || full.external_id !== uid) {
            return keepUncertain("unverified", "found in Intervals.icu, but its steps could not be read to check them: try again in a minute; nothing was sent");
          }
          found = full;
          if (!matchesHeader(found, p.payload)) return keepUncertain("mismatch", MISMATCH);
        }
        if (!found.workout_doc) return keepUncertain("unverified", "found in Intervals.icu without steps: check it in Intervals.icu; nothing was sent");
        const diffs = WS.compareWithDoc({ uid, ...p.payload }, found.workout_doc);
        if (diffs.length) return keepUncertain("mismatch", MISMATCH, { readBackDiffs: diffs });
        const after = await db.updateClaimed(uid, token, { status: "accepted", intervals_event_id: String(found.id), error: null, ...release() });
        if (!after) return busy(await db.getPublication(uid));
        return accepted(after, result, found, changed);
      }
      if (changed) {
        await db.updateClaimed(uid, token, { status: "uncertain", ...hold() });
        return {
          ...result, status: "uncertain", code: "changed_while_uncertain",
          error: "the earlier send of this workout is still unknown, so your changes were not sent: check again, or send the changes as a new workout",
        };
      }
      // Not found (yet): an upstream write can land late, and Intervals.icu has no verified
      // idempotent create. Keep it uncertain; looking again is read-only. Never re-sent automatically.
      return keepUncertain("not_found_yet", "not found in Intervals.icu yet. It is not sent again automatically: check again later, or look in Intervals.icu");
    }

    // The attempt: frozen from here (the row's payload and day are what is sent).
    const started = await db.updateClaimed(uid, token, {
      status: "pending", attempts: (p.attempts || 0) + 1, draft_version: draft.version, payload: snap, day: item.date, error: null,
    });
    if (!started) return busy(await db.getPublication(uid));
    const event = {
      category: "WORKOUT", type: "Run", external_id: uid,
      start_date_local: `${item.date}T00:00:00`,
      name: item.title.trim(),
      description: WS.toIntervalsText(item),
    };
    const sent = await intervals.createEvent(route, draft.athlete_id, event);
    const patch = sent.ok ? { status: "accepted", intervals_event_id: String(sent.event.id), error: null, ...release() }
      : sent.definite ? { status: "failed", error: sent.error, ...release() }
      : { status: "uncertain", error: sent.error, ...hold() };
    const after = await db.updateClaimed(uid, token, patch);
    if (!after) {
      // Our claim expired and another call took over: report what we know, write nothing.
      return { ...result, status: "uncertain", error: "this send took too long and another attempt took over: check again in a minute" };
    }
    if (after.status === "accepted") {
      const out = await accepted(after, result, sent.event);
      // Recovery finds our event only by this marker: if Intervals.icu didn't keep it, say so (never re-send).
      if (!sent.event || sent.event.external_id !== uid) {
        out.markerMissing = true;
        out.warning = "Intervals.icu did not keep this workout's id: it was sent once, but if a later send is interrupted it can't be found automatically";
      }
      return out;
    }
    return { ...result, status: after.status, error: after.error || undefined };
  }

  // Accepted by Intervals.icu: read back (when this call saw the event) and make sure the plan
  // has this publication's own line (the original workout, never later edits).
  async function accepted(p, result, event, changed = !sameWorkout(p.payload, items.find(i => i.uid === p.item_uid))) {
    const original = { uid: p.item_uid, ...p.payload };
    const out = { ...result, date: original.date, status: "accepted" };
    if (p.intervals_event_id) out.eventId = p.intervals_event_id;
    if (changed) {
      out.code = "changed_after_send";
      out.note = "this workout was already sent as it was before your edits: send the changes as a new workout";
    }
    if (!event) out.readBack = "unknown"; // not read in this call: the structure is not verified here
    else {
      out.pushErrors = !!(event.push_errors && event.push_errors.length);
      if (!event.workout_doc) out.readBack = "missing";
      else {
        const diffs = WS.compareWithDoc(original, event.workout_doc);
        out.readBack = diffs.length ? "different" : "ok";
        if (diffs.length) out.readBackDiffs = diffs;
      }
    }
    try {
      const text = await db.mergePlanLine(p.item_uid, WS.toPlanText(original));
      out.planSaved = true;
      out.plan = { weekStart: PD.planWeekKey(PD.sundayOf(original.date)), weekday: PD.weekdayOf(original.date), text: text ?? "" };
    } catch {
      out.planSaved = false;
      out.planError = "accepted by Intervals.icu, but the dashboard plan was not updated: use Repair plan";
    }
    return out;
  }

  function pubRow(item, snap, status, token, until) {
    return {
      draft_id: draft.id, draft_version: draft.version, item_uid: item.uid, athlete_id: draft.athlete_id,
      day: item.date, credential_route: route, payload: snap, status, attempts: 0, plan_saved: false,
      claim_token: token, claimed_until: until,
    };
  }
  // Our event's header: a Run WORKOUT on the same day with the same name as the frozen payload.
  // (Its structure is compared separately, against workout_doc.)
  function matchesHeader(e, payload) {
    return e.category === "WORKOUT" && e.type === "Run"
      && (e.start_date_local || "").slice(0, 10) === payload.date && (e.name || "").trim() === payload.title.trim();
  }
  function release() { return { claim_token: null, claimed_until: null }; }
  function hold() { return { claim_token: null, claimed_until: later(UNCERTAIN_HOLD_SECONDS) }; }
}
