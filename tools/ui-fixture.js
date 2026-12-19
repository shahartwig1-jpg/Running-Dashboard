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
        averageHeartRateInBeatsPerMinute: 138 + Math.round(rnd() * 25), deviceName: r.device, hidden: false,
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

  const inDays = n => ymd(new Date(now.getTime() + n * DAY * 1000));
  const races = [
    { id: 1, name: "City Half Marathon", date: inDays(20), location: "Tel Aviv", race_rsvps: [{ authorName: "Dana K." }, { authorName: "Ben T." }] },
    { id: 2, name: "Night 10K", date: inDays(48), location: "Jerusalem", race_rsvps: [] },
  ];
  const sleep = runners.flatMap(r => [0, 1, 2, 3, 4, 5, 6].map(n => ({ ownerId: r.id, date: inDays(-n), sleepSecs: 6.5 * 3600 + n * 600, sleepScore: 70 + n, avgSleepingHR: 52 })));
  const records = [{ ownerId: "r1", distance: "10k", seconds: 2460, distanceInMeters: 10000, activityId: activities.find(a => a.ownerId === "r1").activityId, startTimeInSeconds: activities.find(a => a.ownerId === "r1").startTimeInSeconds, previousSeconds: 2500 }];
  const detail = a => {
    const n = Math.max(2, Math.floor(a.distanceInMeters / 1000));
    const laps = [...Array(n)].map((_, i) => ({ distanceInMeters: 1000, durationInSeconds: Math.round(a.movingSeconds / n) + (i % 2 ? 6 : -6), averageHeartRateInBeatsPerMinute: a.averageHeartRateInBeatsPerMinute + (i % 3) }));
    const pts = 120, dist = [...Array(pts)].map((_, i) => Math.round(a.distanceInMeters * i / (pts - 1)));
    return { activityId: a.activityId, laps, streams: {
      timeInSeconds: dist.map((_, i) => Math.round(a.movingSeconds * i / (pts - 1))), distanceInMeters: dist,
      heartrate: dist.map((_, i) => a.averageHeartRateInBeatsPerMinute - 10 + Math.round(12 * Math.sin(i / 9) + i / 12)),
      paceSecPerKm: dist.map((_, i) => Math.round(a.movingSeconds / (a.distanceInMeters / 1000) + 12 * Math.sin(i / 7))),
    } };
  };
  return { runners, activities, plan_history, races, sleep, records, detail };
}

// Install the fake backend on a Playwright browser context. role: "coach" | "runner" | "signedOut".
async function installFixture(ctx, { role = "coach", now } = {}) {
  const F = fixture(now);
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
    if (url.includes("/rest/v1/runners")) return json(F.runners);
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
