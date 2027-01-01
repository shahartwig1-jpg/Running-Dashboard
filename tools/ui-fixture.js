// Fake data for design screenshots and checks: made-up runners and runs, never real ones (the repo is public).
// Used by tools/ui-shots.js and tools/ui-a11y.js to answer the page's Supabase calls without any network.
const DAY = 86400;

function fixture(now = new Date()) {
  const runners = [
    { id: "r1", name: "Dana K.", device: "Garmin" },
    { id: "r2", name: "Lior M.", device: "Garmin" },
    { id: "r3", name: "Maya R.", device: "Coros" },
    { id: "r4", name: "Ben T.", device: "Garmin" },
    { id: "r5", name: "Noa G.", device: "Apple Watch" },
    { id: "r6", name: "Tom H.", device: "Garmin" },
  ];
  const nowSec = Math.floor(now.getTime() / 1000);
  const midnight = nowSec - (nowSec % DAY);
  const activities = [];
  // Deterministic "random" so screenshots are stable between runs.
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const names = ["Morning run", "Easy run", "Intervals 6x800", "Tempo 8 km", "Long run", "Recovery jog", "Hill repeats", "Group run"];
  runners.forEach((r, ri) => {
    for (let d = 0; d < 35; d++) {
      if ((d + ri) % 3 === 1 && d % 7 !== 5) continue; // ~4-5 runs a week each
      const km = 5 + Math.round(rnd() * 14 * 10) / 10 + (d % 7 === 5 ? 10 : 0);
      const pace = 255 + Math.round(rnd() * 80); // 4:15-5:35 /km
      const moving = Math.round(km * pace);
      const start = midnight - d * DAY + 6 * 3600 + Math.round(rnd() * 3) * 900 - 2 * 3600;
      activities.push({
        activityId: `f${ri}${String(d).padStart(2, "0")}`, ownerId: r.id,
        activityName: names[(d + ri) % names.length], activityType: d % 11 === 4 ? "Ride" : "Run",
        startTimeInSeconds: start, distanceInMeters: Math.round(km * 1000), durationInSeconds: moving + 40, movingSeconds: moving,
        averageHeartRateInBeatsPerMinute: 138 + Math.round(rnd() * 25), deviceName: r.device, hidden: false, fetchedAt: now.toISOString(),
      });
    }
  });
  activities.sort((a, b) => b.startTimeInSeconds - a.startTimeInSeconds);

  // Plan weeks start on the Saturday before the week (Sunday-first weeks).
  const ymd = d => d.toISOString().slice(0, 10);
  const sunday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - now.getUTCDay()));
  const weekStart = ymd(new Date(sunday.getTime() - DAY * 1000));
  const week = ["Easy 10 km", "Rest", "WU 15' · 6×800 @3:50 r 2' · CD 10'", "Easy 8 km + strides", "Tempo 8 km @4:15", "Rest", "Long run 22 km @5:00-5:20"];
  const plan_history = runners.slice(0, 4).flatMap(r => week.map((text, weekday) => ({ ownerId: r.id, weekStart, weekday, text })));
  // Next week is planned for the first runner only, to check that "Next week" opens a planned week and stops after it.
  const nextStart = ymd(new Date(sunday.getTime() + 6 * DAY * 1000));
  const nextWeek = ["Easy 8 km", "Rest", "WU 2 km · 5×1 km @3:55 r 2' walk · CD 2 km", "", "Easy 10 km", "Rest", "Long run 24 km"];
  plan_history.push(...nextWeek.map((text, weekday) => ({ ownerId: "r1", weekStart: nextStart, weekday, text: text || null })).filter(x => x.text));

  const inDays = n => ymd(new Date(now.getTime() + n * DAY * 1000));
  const races = [
    { id: 1, name: "City Half Marathon", date: inDays(20), location: "Tel Aviv", race_rsvps: [{ authorName: "Dana K." }, { authorName: "Ben T." }] },
    { id: 2, name: "Night 10K", date: inDays(48), location: "Jerusalem", race_rsvps: [] },
  ];
  const sleep = runners.flatMap(r => [0, 1, 2, 3, 4, 5, 6].map(n => ({ ownerId: r.id, date: inDays(-n), sleepSecs: 6.5 * 3600 + n * 600, sleepScore: 70 + n, avgSleepingHR: 52 })));
  const records = [{ ownerId: "r1", distance: "10k", seconds: 2460, distanceInMeters: 10000, activityId: activities.find(a => a.ownerId === "r1").activityId, startTimeInSeconds: activities.find(a => a.ownerId === "r1").startTimeInSeconds, previousSeconds: 2500 }];
  const detail = a => {
    const n = Math.max(2, Math.floor(a.distanceInMeters / 1000));
    const laps = [...Array(n)].map((_, i) => ({ distanceInMeters: 1000, durationInSeconds: Math.round(a.movingSeconds / n) + (i % 2 ? 6 : -6), averageHeartRateInBeatsPerMinute: a.averageHeartRateInBeatsPerMinute + (i % 3), elevationGainInMeters: 4 + (i % 4) * 3 }));
    const pts = 120, dist = [...Array(pts)].map((_, i) => Math.round(a.distanceInMeters * i / (pts - 1)));
    return { activityId: a.activityId, laps, streams: {
      timeInSeconds: dist.map((_, i) => Math.round(a.movingSeconds * i / (pts - 1) + (i && i < pts - 1 ? 18 * Math.sin(i / 5) : 0))), distanceInMeters: dist, // uneven km splits
      heartrate: dist.map((_, i) => a.averageHeartRateInBeatsPerMinute - 10 + Math.round(12 * Math.sin(i / 9) + i / 12)),
      paceSecPerKm: dist.map((_, i) => Math.round(a.movingSeconds / (a.distanceInMeters / 1000) + 12 * Math.sin(i / 7))),
    } };
  };
  // Workout inbox: requests from fake runners, one with a draft the processor made, one in the builder, one still waiting.
  const ymdIn = n => new Date(now.getTime() + n * 86400000 + 3 * 3600000).toISOString().slice(0, 10);
  const st = (role, length, target = { type: "open" }) => ({ kind: "step", role, length, target });
  const workout_inbox = [
    { id: "11111111-1111-4111-8111-111111111111", athlete_id: "r2", requested_date: ymdIn(1), kind: "text", status: "ready", created_at: now.toISOString(),
      body_text: "15' warm-up, 5x1 km at 4:10 with 2' easy, cool-down", processor_note: null,
      draft_item: { uid: "wb_aaaaaaaaaaaaaaaaaaaaaaaa", date: ymdIn(1), title: "5 × 1 km", steps: [
        st("warmup", { type: "time", seconds: 900 }),
        { kind: "repeat", reps: 5, steps: [st("work", { type: "distance", meters: 1000 }, { type: "pace", min: 247, max: 253 }), st("recovery", { type: "time", seconds: 120 })] },
        st("cooldown", { type: "time", seconds: 1800 })] } },
    { id: "22222222-2222-4222-8222-222222222222", athlete_id: "r3", requested_date: ymdIn(2), kind: "photo", status: "ready", created_at: now.toISOString(),
      body_text: null, processor_note: "Read from a photo of a training sheet.",
      draft_item: { uid: "wb_bbbbbbbbbbbbbbbbbbbbbbbb", date: ymdIn(2), title: "Easy 8 km", steps: [st("work", { type: "distance", meters: 8000 })] } },
    { id: "33333333-3333-4333-8333-333333333333", athlete_id: "r1", requested_date: ymdIn(3), kind: "text", status: "pending", created_at: now.toISOString(),
      body_text: "Long run 18 km easy", processor_note: null, draft_item: null },
    { id: "44444444-4444-4444-8444-444444444444", athlete_id: "r1", requested_date: ymdIn(-2), kind: "text", status: "sent", created_at: now.toISOString(),
      body_text: "6x800", processor_note: null, draft_item: { uid: "wb_cccccccccccccccccccccccc", date: ymdIn(-2), title: "6 × 800 m", steps: [st("work", { type: "distance", meters: 800 })] } },
  ];
  // Home page: daily steps for the last week, and heart-rate thresholds for the two completed months (Israel time).
  const daily_steps = runners.flatMap(r => [0, 1, 2, 3, 4, 5, 6, 7].map(n => ({ ownerId: r.id, date: inDays(-n), steps: 6000 + n * 700 + r.id.length * 300 })));
  const [y, m] = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit" }).format(now).split("-").map(Number);
  const monthBack = k => new Date(Date.UTC(y, m - 1 - k, 1)).toISOString().slice(0, 10);
  const hr_thresholds = [
    { ownerId: "r1", month: monthBack(1), runs: 14, lthr: 171, lthrPace: 247, lthrPaceMethod: "fit", lthrDate: monthBack(1).slice(0, 8) + "12", lthrConfidence: "ok", lthrReason: null,
      aet: 152, aetPace: 298, aetPaceMethod: "fit", aetDate: monthBack(1).slice(0, 8) + "21", aetMethod: "decoupling", aetConfidence: "ok" },
    { ownerId: "r1", month: monthBack(2), runs: 12, lthr: 170, lthrPace: 254, lthrPaceMethod: "fit", lthrDate: monthBack(2).slice(0, 8) + "08", lthrConfidence: "ok", lthrReason: null,
      aet: 150, aetPace: null, aetPaceMethod: null, aetDate: null, aetMethod: "estimate", aetConfidence: "low" },
    { ownerId: "r2", month: monthBack(1), runs: 3, lthr: null, lthrPace: null, aet: null, aetPace: null, aetMethod: null },
  ];
  return { runners, activities, plan_history, races, sleep, records, detail, workout_inbox, daily_steps, hr_thresholds };
}

// Install the fake backend on a Playwright browser context. role: "coach" | "runner" | "signedOut".
// groups: true = two training groups (r1-r4 "Main group", r5-r6 "New trainees"); a runner gets only their
// own group's rows, as the database's row-level security would send them.
// home: "busy" = the runner (r1) also did a strength session today; "empty" = nothing today, no plan today,
// no thresholds, steps or sleep (the Home page's empty and missing states).
async function installFixture(ctx, { role = "coach", now, groups = false, home = null } = {}) {
  const F = fixture(now);
  const todayStart = Math.floor((now || new Date()).getTime() / 1000 / DAY) * DAY;
  if (home === "busy") F.activities.unshift({ activityId: "fstr", ownerId: "r1", activityName: "Gym: legs and core", activityType: "WeightTraining",
    startTimeInSeconds: todayStart + 17 * 3600, distanceInMeters: 0, durationInSeconds: 2700, movingSeconds: 2700, hidden: false });
  // "lowconf": last month had no hard effort (anaerobic low confidence), so nothing is compared.
  // It also has only 3 earlier days of steps ("Average of 3 days").
  if (home === "lowconf") {
    Object.assign(F.hr_thresholds[0], { lthr: 158, lthrPace: 281, lthrPaceMethod: "observed", lthrConfidence: "low", lthrReason: "low_effort", aetConfidence: "low" });
    const r1Days = F.daily_steps.filter(x => x.ownerId === "r1").map(x => x.date).sort().reverse().slice(0, 4); // today + 3 days
    F.daily_steps = F.daily_steps.filter(x => x.ownerId !== "r1" || r1Days.includes(x.date));
  }
  if (home === "empty") {
    F.activities = F.activities.filter(a => !(a.ownerId === "r1" && a.startTimeInSeconds >= todayStart - 2 * 3600));
    F.plan_history = F.plan_history.filter(p => p.ownerId !== "r1");
    F.hr_thresholds = []; F.daily_steps = F.daily_steps.filter(x => x.ownerId !== "r1"); F.sleep = F.sleep.filter(x => x.ownerId !== "r1");
  }
  if (groups) {
    F.runners.forEach((r, i) => { r.group_id = i < 4 ? "main" : "g2"; });
    F.groups = [{ id: "main", name: "Main group" }, { id: "g2", name: "New trainees" }];
    if (role === "runner") {
      const ids = new Set(F.runners.filter(r => r.group_id === "main").map(r => r.id));
      F.runners = F.runners.filter(r => ids.has(r.id));
      for (const k of ["activities", "plan_history", "sleep", "records"]) F[k] = F[k].filter(x => ids.has(x.ownerId));
      F.groups = F.groups.slice(0, 1);
    }
  }
  const email = role === "coach" ? "coach@example.com" : "runner@example.com";
  await ctx.addInitScript(([signedIn, email]) => {
    if (signedIn) localStorage.setItem("runDashboardSession", JSON.stringify({ access_token: "tok", refresh_token: "r", expires_at: 4102444800, user: { id: "u1", email } }));
    localStorage.setItem("notifyPromptLater", String(Date.now()));
    localStorage.setItem("wb.preview", "1");
  }, [role !== "signedOut", email]);
  await ctx.route("**/*", route => {
    const url = route.request().url();
    const json = body => route.fulfill({ json: body });
    if (url.startsWith("http://localhost:")) return route.continue();
    if (url.includes("/rest/v1/workout_inbox")) {
      const m = route.request().method();
      if (m === "GET") return json(role === "runner" ? F.workout_inbox.filter(r => r.athlete_id === "r1") : F.workout_inbox);
      if (m === "POST") return json([{ ...JSON.parse(route.request().postData() || "{}"), id: "55555555-5555-4555-8555-555555555555", athlete_id: "r1", status: "pending", created_at: new Date().toISOString() }]);
      return route.fulfill({ status: 204, body: "" });
    }
    if (url.includes("/storage/v1/object/workout-inbox/")) return json({ Key: "ok" });
    if (url.includes("/rest/v1/runners")) return json(F.runners);
    if (url.includes("/rest/v1/daily_steps")) return json(F.daily_steps);
    if (url.includes("/rest/v1/hr_thresholds")) return json(F.hr_thresholds);
    if (url.includes("/rest/v1/groups")) return json(F.groups || []);
    if (url.includes("/rest/v1/roles")) return json([{ email: "coach@example.com", role: "coach" }]);
    if (url.includes("/rest/v1/activities")) return json(F.activities);
    if (url.includes("/rest/v1/plan_history")) return json(F.plan_history);
    if (url.includes("/rest/v1/races")) return json(F.races);
    if (url.includes("/rest/v1/sleep")) return json(F.sleep);
    if (url.includes("/rest/v1/records")) return json(F.records);
    if (url.includes("/rest/v1/rpc/my_runner_id")) return json(role === "runner" ? "r1" : null);
    if (url.includes("/rest/v1/activity_details") && url.includes("activityId=eq.")) {
      const id = decodeURIComponent(url.split("activityId=eq.")[1].split("&")[0]);
      const a = F.activities.find(x => x.activityId === id);
      return json(a ? [F.detail(a)] : []);
    }
    if (url.includes("/functions/v1/workout-publish")) return json({ preflight: true, garmin: { uploadWorkouts: true, training: true }, conflicts: [], thresholdPace: 225, items: [] });
    if (url.includes("/rest/v1/")) return json([]);
    if (url.includes("/functions/v1/")) return json({});
    return route.fulfill({ status: 404, body: "" }); // map tiles, fonts, anything external
  });
  return F;
}

module.exports = { fixture, installFixture };
