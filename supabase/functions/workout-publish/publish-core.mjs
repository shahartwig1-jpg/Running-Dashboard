// The workout-publish logic, with every outside call injected (db, intervals, auth helpers),
// so it runs the same in the Edge Function (index.ts) and in Node tests (test/workout-publish.test.js).
//
// One call publishes the selected items of ONE draft version for ONE athlete:
//   1. who: a logged-in coach who owns the draft; the athlete must have a server-side credential route;
//   2. what: the exact stored draft version; every selected item must validate;
//   3. collisions: other workouts already on that day -> nothing is sent unless the coach chose
//      "add" (send anyway) or "skip" (leave those days out). Replace is deliberately not offered;
//   4. idempotency: a publication row with the item's uid exists BEFORE Intervals.icu is called,
//      and that uid is sent as the event uid with upsertOnUid, so a retry can't make a second event.
//      An item whose earlier send ended unknown is reconciled by reading the day back first;
//   5. the Intervals.icu write and the plan_history write are recorded separately: a failed plan
//      save is repaired on the next call without sending the workout again.

export const MAX_ITEMS_PER_CALL = 14;
export const MAX_ATTEMPTS_PER_HOUR = 60;

const ok = body => ({ status: 200, body });
const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

// "Easy 12 km" on a day that already says "Rest" or nothing -> the new text; else both, once.
export function mergePlanText(existing, added) {
  const cur = (existing || "").trim();
  if (!cur || /^(rest|off|מנוחה|-|—)$/i.test(cur)) return added;
  if (cur.includes(added)) return cur;
  return `${cur} + ${added}`;
}

export async function publish({ user, request, deps }) {
  const { db, intervals, isCoach, routeFor, WS, PD, now = () => new Date() } = deps;

  // 1. who
  if (!user || !user.id || !user.email) return fail(401, "not logged in");
  if (!(await isCoach(user.email))) return fail(403, "only a coach can send workouts");
  const { draftId, version, itemUids, collision } = request || {};
  if (typeof draftId !== "string" || !Number.isInteger(version) || !Array.isArray(itemUids) || !itemUids.length)
    return fail(400, "draftId, version and itemUids are required");
  if (itemUids.length > MAX_ITEMS_PER_CALL) return fail(400, `at most ${MAX_ITEMS_PER_CALL} workouts per send`);
  if (collision !== undefined && collision !== "add" && collision !== "skip") return fail(400, "collision must be add or skip");

  const draft = await db.getDraft(draftId);
  if (!draft || draft.owner_user_id !== user.id) return fail(404, "draft not found");
  if (draft.version !== version) return fail(409, "the draft changed since you reviewed it: review it again", { code: "stale_version", version: draft.version });
  const route = routeFor(draft.athlete_id);
  if (!route) return fail(403, "this runner is not set up for sending workouts");
  if ((await db.countRecentAttempts(user.id, new Date(now().getTime() - 3600e3))) >= MAX_ATTEMPTS_PER_HOUR)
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

  // Earlier publications of these items (a retry, or a second tap).
  const prior = new Map();
  for (const item of items) {
    const p = await db.getPublication(item.uid);
    if (p) {
      if (p.athlete_id !== draft.athlete_id || p.draft_id !== draft.id) return fail(409, "this workout was already sent from another draft", { uid: item.uid });
      if (p.credential_route !== route) return fail(409, "the runner's access changed since the last attempt: resolve it before sending again", { uid: item.uid });
      prior.set(item.uid, p);
    }
  }

  // 3. collisions (read-only): other workouts on the same day, before anything is written.
  const conflicts = [];
  const dayEvents = new Map();
  for (const item of items) {
    const p = prior.get(item.uid);
    if (p && p.status === "accepted") continue;
    const events = await intervals.listEvents(route, draft.athlete_id, item.date);
    dayEvents.set(item.uid, events);
    const others = events.filter(e => e.category === "WORKOUT" && e.uid !== item.uid);
    if (others.length) conflicts.push({ uid: item.uid, date: item.date, existing: others.map(e => e.name || "Workout") });
  }
  if (conflicts.length && !collision) return fail(409, "some days already have a workout", { code: "conflict", conflicts });

  const results = [];
  const conflictUids = new Set(conflicts.map(c => c.uid));
  for (const item of items) {
    let p = prior.get(item.uid);
    const result = { uid: item.uid, date: item.date };

    if (!(p && p.status === "accepted") && conflictUids.has(item.uid) && collision === "skip") {
      if (!p) p = await db.insertPublication(pubRow(draft, item, route, "skipped_conflict"));
      if (!p) return fail(409, "this workout is being sent right now", { uid: item.uid });
      else await db.updatePublication(p.id, { status: "skipped_conflict", draft_version: draft.version });
      results.push({ ...result, status: "skipped_conflict" });
      continue;
    }

    // 4. the row exists before the upstream call
    if (!p) p = await db.insertPublication(pubRow(draft, item, route, "pending")); // null = another call inserted it first
    if (!p) { results.push({ ...result, status: "pending", error: "this workout is being sent right now" }); continue; }

    if (p.status !== "accepted") {
      // An earlier attempt that ended unknown (or never got an answer): look before sending.
      if (p.status === "uncertain" || p.status === "pending") {
        const events = dayEvents.get(item.uid) || await intervals.listEvents(route, draft.athlete_id, item.date);
        const found = events.find(e => e.uid === item.uid);
        if (found) {
          p = await db.updatePublication(p.id, { status: "accepted", intervals_event_id: String(found.id), error: null });
        }
      }
      if (p.status !== "accepted") {
        p = await db.updatePublication(p.id, { status: "pending", attempts: (p.attempts || 0) + 1, draft_version: draft.version });
        const event = {
          category: "WORKOUT", type: "Run", uid: item.uid,
          start_date_local: `${item.date}T00:00:00`,
          name: item.title.trim(),
          description: WS.toIntervalsText(item),
        };
        const sent = await intervals.createEvent(route, draft.athlete_id, event);
        if (sent.ok) {
          p = await db.updatePublication(p.id, { status: "accepted", intervals_event_id: String(sent.event.id), error: null });
          result.pushErrors = !!(sent.event.push_errors && sent.event.push_errors.length);
          if (sent.event.workout_doc) {
            const diffs = WS.compareWithDoc(item, sent.event.workout_doc);
            if (diffs.length) result.readBackDiffs = diffs;
          }
        } else if (sent.definite) {
          p = await db.updatePublication(p.id, { status: "failed", error: sent.error });
        } else {
          p = await db.updatePublication(p.id, { status: "uncertain", error: sent.error });
        }
      }
    }

    result.status = p.status;
    if (p.intervals_event_id) result.eventId = p.intervals_event_id;
    if (p.error && p.status !== "accepted") result.error = p.error;

    // 5. the dashboard's plan, only after Intervals.icu accepted it, and repaired if it failed before
    if (p.status === "accepted" && !p.plan_saved) {
      try {
        const weekStart = PD.planWeekKey(PD.sundayOf(item.date));
        const weekday = PD.weekdayOf(item.date);
        const current = await db.getPlanText(draft.athlete_id, weekStart, weekday);
        const text = mergePlanText(current, WS.toPlanText(item));
        await db.upsertPlanRow({ ownerId: draft.athlete_id, weekStart, weekday, text, fetchedAt: now().toISOString() });
        p = await db.updatePublication(p.id, { plan_saved: true });
      } catch {
        result.planError = "saved in Intervals.icu, but the dashboard plan was not updated: send again to repair it";
      }
    }
    result.planSaved = !!p.plan_saved;
    results.push(result);
  }

  // Garmin switches: a warning only, never proof that the watch got it.
  let garmin = null;
  try {
    const a = await intervals.getAthlete(route, draft.athlete_id);
    garmin = { uploadWorkouts: a.icu_garmin_upload_workouts === true, training: a.icu_garmin_training === true };
  } catch { /* unknown */ }

  return ok({ results, garmin });
}

function pubRow(draft, item, route, status) {
  return {
    draft_id: draft.id, draft_version: draft.version, item_uid: item.uid, athlete_id: draft.athlete_id,
    day: item.date, credential_route: route, status, attempts: 0, plan_saved: false,
  };
}
