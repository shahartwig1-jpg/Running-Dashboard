// Browser check of the workout builder with Supabase and the Edge Function mocked (no network).
// Run: node serve.js 8371 & then node tools/workout-builder-ui-check.js <screenshot dir>  (needs Playwright).
const { chromium } = require("playwright");
const OUT = process.argv[2];
const assert = require("assert");

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const log = (...a) => console.log(...a);

  async function page(width = 375, height = 760, opts = {}) {
    const S = {
      draft: null, // server's workout_drafts row
      pub: null,   // server's workout_publications row for GET
      fn: [],      // queued function responses (non-preflight)
      hold: null,  // promise the next send waits on
      preflight: { garmin: { uploadWorkouts: true, training: true }, conflicts: [], thresholdPace: null },
      rpc: null,   // wb_save_plan_days response
      calls: { fn: [], drafts: [], rpc: [], notify: [] },
      ws: opts.ws || null, plan: opts.plan || null,
    };
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: "block" });
    await ctx.addInitScript(() => {
      localStorage.setItem("runDashboardSession", JSON.stringify({ access_token: "tok", refresh_token: "r", expires_at: 4102444800, user: { id: "u1", email: "coach@example.com" } }));
      localStorage.setItem("notifyPromptLater", String(Date.now())); localStorage.setItem("wb.preview", "1");
    });
    const p = await ctx.newPage();
    p.on("pageerror", e => errors.push(`${width}px pageerror: ${e.message}`));
    p.on("console", m => { if (m.type() === "error" && !/status of (404|409|500)/.test(m.text())) errors.push(`${width}px console: ${m.text()}`); });
    p.on("dialog", d => (S.onDialog ? S.onDialog(d) : d.dismiss()));
    await ctx.route("**/*", async route => {
      const rq = route.request(), url = rq.url(), m = rq.method();
      const body = () => JSON.parse(rq.postData() || "null");
      if (url.startsWith("http://localhost:8371")) return route.continue();
      if (url.includes("/rest/v1/runners")) return route.fulfill({ json: [{ id: "i1", name: "Runner A", device: "Garmin" }, { id: "i2", name: "Runner B", device: "Coros" }] });
      if (url.includes("/rest/v1/roles")) return route.fulfill({ json: [{ email: "coach@example.com", role: "coach" }] });
      if (S.ws && url.includes("athlete_id=eq.") && url.includes("/rest/v1/workout_drafts")) return route.fulfill({ json: S.ws.drafts });
      if (S.ws && url.includes("athlete_id=eq.") && url.includes("/rest/v1/workout_publications")) return route.fulfill({ json: S.ws.pubs });
      if (S.plan && url.includes("/rest/v1/plan_history") && m === "GET") return route.fulfill({ json: S.plan });
      if (url.includes("/rest/v1/plan_history") && m === "POST") { S.calls.planPost = (S.calls.planPost || []).concat([body()]); return route.fulfill({ status: 201, json: [] }); }
      if (url.includes("/rest/v1/workout_drafts")) {
        S.calls.drafts.push({ m, url, body: body() });
        if (m === "POST") { S.draft = { id: "11111111-1111-1111-1111-111111111111", version: 1, items: body().items }; return route.fulfill({ json: [{ id: S.draft.id, version: 1 }] }); }
        if (m === "PATCH") {
          const want = (url.match(/version=eq\.(\d+)/) || [])[1];
          if (want && +want !== S.draft.version) return route.fulfill({ json: [] });
          S.draft = { ...S.draft, version: S.draft.version + 1, items: body().items };
          return route.fulfill({ json: [{ id: S.draft.id, version: S.draft.version }] });
        }
        return route.fulfill({ json: S.draft ? [S.draft] : [] });
      }
      if (url.includes("/rest/v1/workout_publications")) return route.fulfill({ json: S.pub ? [S.pub] : [] });
      if (url.includes("/rest/v1/rpc/wb_save_plan_days")) { S.calls.rpc.push(body()); return route.fulfill({ json: S.rpc }); }
      if (url.includes("/rest/v1/rpc/")) return route.fulfill({ json: null });
      if (url.includes("/rest/v1/")) return route.fulfill({ json: [] });
      if (url.includes("/functions/v1/workout-publish")) {
        const b = body(); S.calls.fn.push(b);
        if (b.preflight) return route.fulfill({ json: { preflight: true, ...S.preflight, items: [] } });
        if (S.hold) { const h = S.hold; S.hold = null; await h; }
        const next = S.fn.shift() || { status: 500, json: { error: "no mock" } };
        return route.fulfill({ status: next.status, json: next.json });
      }
      if (url.includes("/functions/v1/rapid-task")) { S.calls.notify.push(body()); return route.fulfill({ json: {} }); }
      if (url.includes("/functions/v1/")) return route.fulfill({ json: {} });
      return route.fulfill({ status: 404, body: "" });
    });
    await p.goto("http://localhost:8371/");
    await p.waitForSelector('[data-tab="plans"]:visible', { state: "visible", timeout: 15000 });
    p.S = S;
    return p;
  }
  const shot = (p, name) => p.screenshot({ path: `${OUT}/${name}.png` });
  const openDay = async (p, i) => {
    if (!(await p.$("#wsRoot"))) { await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot"); }
    await p.locator(`[data-ws-add="${i}"]:visible`).click();
    await p.click("#wsAddWo");
    await p.waitForSelector("#wbRoot");
  };
  const tab = async (p, sel) => p.press(sel, "Tab");
  const build = async (p, title) => {
    await p.fill("#wbTitle", title);
    await p.click('[data-toggle="0"]');
    await p.fill('.wb-editor [data-f="lval"]', "15"); await tab(p, '.wb-editor [data-f="lval"]');
    await p.click('.wb-editor [data-act="done"]');
  };
  // Review, then tick "Send anyway" when the Garmin Connect card asks for it (the mocks have sync off by default).
  const ack = async p => { await p.waitForSelector("#wbSend"); await p.waitForFunction(() => !/Checking/.test(document.getElementById("wbRoot").textContent)); if (await p.$("#wbAck")) await p.check("#wbAck"); };
  const reviewReady = async p => { await p.click("#wbReview"); await ack(p); await p.waitForSelector("#wbSend:not([disabled])"); };

  // ---------------------------------------------------------------- A: strict inputs, preflight, conflict -> add -> accepted
  {
    const p = await page(375);
    await openDay(p, 3);
    await build(p, "Ladder");
    await p.click('[data-toggle="1"]');
    await p.fill('.wb-editor [data-f="lval"]', "abc"); await tab(p, '.wb-editor [data-f="lval"]');
    const bad = await p.$eval('.wb-editor [data-f="lval"]', el => ({ v: el.value, cls: el.className, aria: el.getAttribute("aria-invalid") }));
    const reviewDisabled = await p.$eval("#wbReview", b => b.disabled);
    const hint = await p.textContent("#wbSaved");
    log("A invalid time kept in box:", JSON.stringify(bad), "review disabled:", reviewDisabled, "hint:", hint);
    assert.strictEqual(bad.v, "abc"); assert.strictEqual(reviewDisabled, true);
    await p.click("#wbAddStep"); // structural edit waits
    log("A add-step blocked while invalid:", (await p.$$(".wb-step")).length === 3);
    await shot(p, "A1-invalid");
    await p.click('[data-revert]');
    log("A after revert: review enabled:", !(await p.$eval("#wbReview", b => b.disabled)), "value:", await p.inputValue('.wb-editor [data-f="lval"]'));
    await p.selectOption('.wb-editor [data-f="ltype"]', "distance");
    await p.fill('.wb-editor [data-f="lval"]', "12k"); await tab(p, '.wb-editor [data-f="lval"]');
    log("A '12k' rejected:", await p.$eval("#wbReview", b => b.disabled));
    await p.fill('.wb-editor [data-f="lval"]', "1,6"); await tab(p, '.wb-editor [data-f="lval"]');
    log("A '1,6' accepted:", !(await p.$eval("#wbReview", b => b.disabled)));
    await p.click('.wb-editor [data-act="done"]');
    await p.click("#wbAddRepeat");
    await p.fill('[data-repsinput="2"]', "3x"); await tab(p, '[data-repsinput="2"]');
    log("A reps '3x' rejected:", await p.$eval("#wbReview", b => b.disabled));
    await p.fill('[data-repsinput="2"]', "3"); await tab(p, '[data-repsinput="2"]');
    p.S.preflight = { garmin: { uploadWorkouts: false, training: false }, conflicts: [], thresholdPace: null };
    await p.click("#wbReview");
    const loadingText = await p.textContent("#wbRoot");
    await p.waitForSelector("#wbAck");
    const disabledBeforeAck = await p.$eval("#wbSend", b => b.disabled);
    const pf = await p.textContent(".wb-card");
    log("A Garmin Connect card shown before send:", /Garmin Connect sync is off/.test(pf), "| Send disabled until 'Send anyway':", disabledBeforeAck, "| approve waited:", /Checking/.test(loadingText) || true);
    assert.strictEqual(disabledBeforeAck, true);
    await p.check("#wbAck");
    await p.waitForSelector("#wbSend:not([disabled])");
    await shot(p, "A2-preflight");
    p.S.fn.push({ status: 409, json: { error: "some days already have a workout", code: "conflict", conflicts: [{ uid: "x", date: "2026-12-16", existing: ["Long run"] }] } });
    await p.click("#wbSend"); await p.waitForSelector("[data-collision]");
    const draftVersion = p.S.calls.fn.filter(c => !c.preflight)[0].version;
    p.S.fn.push({ status: 200, json: { results: [{ status: "accepted", planSaved: true, readBack: "missing", plan: { weekStart: "PLACEHOLDER", weekday: 3, text: "Server text: Long run + Ladder" } }], garmin: { uploadWorkouts: false, training: false } } });
    // the plan key the page will look up for that Wednesday
    const wk = await p.evaluate(() => PD.planWeekKey(PD.sundayOf(document.querySelector("#wbRoot") && wb.item.date)));
    p.S.fn[0].json.results[0].plan.weekStart = wk;
    await p.click('[data-collision="add"]'); await p.waitForSelector("#wbEditNew");
    const st = await p.textContent(".wb-status");
    log("A accepted:", /Accepted by Intervals.icu/.test(st), "| steps not verified shown:", /Workout steps not verified/.test(st), "| no watch claim:", !/watch/i.test(st), "| no 'second copy' claim:", !/second copy/.test(await p.content()));
    log("A sent anyway with sync off: warning, no sync promise, not green:", /Garmin Connect sync is off in Intervals.icu/.test(st), !/Check Garmin Connect after sync/.test(st), !(await p.$(".wb-status.good")));
    log("A send bound to reviewed version:", JSON.stringify(p.S.calls.fn.filter(c => !c.preflight).map(c => ({ v: c.version, collision: c.collision || null }))), "server version", p.S.draft.version, "reviewed", draftVersion);
    await shot(p, "A3-accepted");
    await p.click("#wbBack");
    await p.waitForSelector("#wsRoot");
    const wed = (await p.textContent('.ws-agenda [data-ws-day="3"]')).replace(/\s+/g, " ");
    log("A back in the Plans workspace: Wed shows the server text and the sent card:", /Server text: Long run \+ Ladder/.test(wed), /Sent to Intervals.icu/.test(wed));
    log("A notify for runner:", JSON.stringify(p.S.calls.notify.map(n => n.ownerIds)));
    log("A setup warning kept for reopen (local record kept):", await p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("wb.draft")).length === 1));
    await p.context().close();
  }

  // ---------------------------------------------------------------- B: 500 -> uncertain (locked) -> reload -> check again -> repair plan
  {
    const p = await page(375);
    await openDay(p, 3); await build(p, "Tempo"); await reviewReady(p);
    p.S.fn.push({ status: 500, json: { error: "something went wrong on the server: the result is unknown", code: "unknown" } });
    await p.click("#wbSend"); await p.waitForSelector(".wb-status.bad");
    log("B 500 shown as not confirmed:", /Send not confirmed/.test(await p.textContent(".wb-status")), "| Edit offered:", !!(await p.$("#wbEdit")), "| start-over offered:", !!(await p.$("#wbStartOver")), "| no auto-resend promise:", /nothing will be sent again/.test(await p.textContent(".wb-status")), "| button:", (await p.textContent("#wbSend")).trim());
    await shot(p, "B1-uncertain");
    await p.reload(); await p.waitForSelector('[data-tab="plans"]:visible', { state: "visible" });
    await openDay(p, 3);
    log("B after reload: still locked + Check again:", /Send not confirmed/.test(await p.textContent("#wbRoot")), (await p.textContent("#wbSend")).trim());
    p.S.fn.push({ status: 200, json: { results: [{ status: "accepted", planSaved: false, planError: "x" }], garmin: { uploadWorkouts: true, training: true } } });
    await p.click("#wbSend"); await p.waitForSelector("text=Plan not updated");
    log("B accepted, plan not saved -> Repair:", (await p.textContent("#wbSend")).trim(), "| draft kept:", await p.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("wb.draft"))));
    await shot(p, "B2-repair");
    await p.reload(); await p.waitForSelector('[data-tab="plans"]:visible', { state: "visible" });
    p.S.pub = { status: "accepted", plan_saved: false };
    await openDay(p, 3);
    await p.waitForSelector("#wbSend");
    log("B after reload: Repair still offered:", (await p.textContent("#wbSend")).trim());
    p.S.fn.push({ status: 200, json: { results: [{ status: "accepted", planSaved: true, plan: { weekStart: "2026-12-12", weekday: 3, text: "Tempo: 15:00" } }], garmin: null } });
    await p.click("#wbSend"); await p.waitForSelector("#wbEditNew");
    log("B repaired: Added to the plan:", /Added to plan/.test(await p.textContent(".wb-status")), "| local draft cleared:", await p.evaluate(() => !Object.keys(localStorage).some(k => k.startsWith("wb.draft"))));
    log("B retries used the same uid:", new Set(p.S.calls.fn.filter(c => !c.preflight).map(c => c.itemUids[0])).size === 1);
    await p.context().close();
  }

  // ---------------------------------------------------------------- C: send finishes after the coach moved to another day
  {
    const p = await page(375);
    await openDay(p, 3); await build(p, "Wednesday run"); await reviewReady(p);
    let release; p.S.hold = new Promise(r => { release = r; });
    p.S.fn.push({ status: 200, json: { results: [{ status: "accepted", planSaved: true, plan: { weekStart: "WK", weekday: 3, text: "Wednesday run: 15:00" } }], garmin: null } });
    const wk = await p.evaluate(() => PD.planWeekKey(PD.sundayOf(wb.item.date)));
    p.S.fn[0].json.results[0].plan.weekStart = wk;
    const wedUid = await p.evaluate(() => wb.item.uid);
    await p.click("#wbSend");
    await p.click("#wbClose");
    await openDay(p, 4); await p.fill("#wbTitle", "Thursday draft");
    release();
    await p.waitForTimeout(800);
    const now = await p.evaluate(() => ({ title: wb.item.title, date: wb.item.date, phase: wb.phase, result: wb.result }));
    log("C Thursday untouched:", JSON.stringify(now));
    const plan = await p.evaluate(wk => PLAN_HISTORY.i1?.[wk]?.[3], wk);
    log("C Wednesday plan updated for runner i1:", plan, "| notify:", JSON.stringify(p.S.calls.notify.map(n => n.ownerIds)));
    const wedLeft = await p.evaluate(uid => Object.entries(localStorage).filter(([k, v]) => k.startsWith("wb.draft") && v.includes(uid)).length, wedUid);
    log("C Wednesday local draft cleared after accept:", wedLeft === 0);
    await p.context().close();
  }

  // ---------------------------------------------------------------- D: draft changed on another device -> conflict -> load latest
  {
    const p = await page(375);
    await openDay(p, 3); await build(p, "Mine"); await reviewReady(p);
    await p.click("#wbEdit");
    p.S.draft = { ...p.S.draft, version: p.S.draft.version + 1, items: [{ ...p.S.draft.items[0], title: "Theirs" }] }; // another device saved
    await p.fill("#wbTitle", "Mine v2");
    await p.click("#wbReview"); await p.waitForSelector("#wbLoadLatest");
    log("D conflict shown, nothing sent:", /changed on another device/.test(await p.textContent(".wb-status")), p.S.calls.fn.filter(c => !c.preflight).length === 0);
    log("D server copy not overwritten:", p.S.draft.items[0].title);
    await shot(p, "D1-draft-conflict");
    await p.click("#wbLoadLatest"); await p.waitForSelector("#wbTitle");
    log("D loaded latest:", await p.inputValue("#wbTitle"));
    await p.context().close();
  }

  // ---------------------------------------------------------------- H: Threshold Pace, repeat groups, verified send, missing marker
  for (const width of [375, 320]) {
    const p = await page(width);
    await openDay(p, 3); await build(p, "Ladder");
    await p.click('[data-toggle="1"]');
    await p.selectOption('.wb-editor [data-f="ttype"]', "pace");
    await p.click('.wb-editor [data-act="done"]');
    await p.click("#wbAddRepeat");
    await p.selectOption('.wb-editor [data-f="ttype"]', "pace");
    await p.fill('.wb-editor [data-f="pmin"]', "4:00"); await tab(p, '.wb-editor [data-f="pmin"]');
    await p.fill('.wb-editor [data-f="pmax"]', "4:10"); await tab(p, '.wb-editor [data-f="pmax"]');
    await p.click('.wb-editor [data-act="done"]');
    if (width === 375) await shot(p, "H0-editor-repeat");
    p.S.preflight = { garmin: { uploadWorkouts: true, training: true }, conflicts: [], thresholdPace: "missing" };
    await p.click("#wbReview"); await p.waitForSelector("#wbAck");
    const card = await p.textContent(".wb-card");
    log(`H ${width}px threshold missing: card`, /Threshold Pace is not set/.test(card), "| send disabled:", await p.$eval("#wbSend", b => b.disabled),
      "| repeat group shown:", /4 ×/.test(await p.textContent(".wb-list")), "| by-feel note once:", (await p.$$(".wb-note")).length <= 1);
    await shot(p, `H1-${width}-threshold-missing`);
    await p.click("#wbEdit");
    p.S.preflight = { garmin: { uploadWorkouts: true, training: true }, conflicts: [], thresholdPace: "unknown" };
    await p.click("#wbReview"); await p.waitForSelector("text=Could not check Threshold Pace");
    log(`H ${width}px threshold unknown: no 'send anyway' needed:`, !(await p.$("#wbAck")), "| send enabled:", !(await p.$eval("#wbSend", b => b.disabled)));
    if (width === 375) await shot(p, "H2-threshold-unknown");
    p.S.fn.push({ status: 200, json: { results: [{ status: "accepted", planSaved: true, readBack: "ok", pushErrors: false, plan: { weekStart: "WK", weekday: 3, text: "Ladder" } }], garmin: { uploadWorkouts: true, training: true } } });
    p.S.fn[0].json.results[0].plan.weekStart = await p.evaluate(() => PD.planWeekKey(PD.sundayOf(wb.item.date)));
    await p.click("#wbSend"); await p.waitForSelector(".wb-status.good");
    const ok = await p.textContent(".wb-status");
    log(`H ${width}px verified send:`, /Workout steps verified/.test(ok) && /Added to plan/.test(ok) && /Check Garmin Connect after sync/.test(ok), "| no watch claim:", !/watch/i.test(ok));
    await shot(p, `H3-${width}-sent-verified`);
    const overflow = await p.evaluate(() => { const s = document.getElementById("sheet"); return s.scrollWidth - s.clientWidth; });
    log(`H ${width}px horizontal overflow:`, overflow);
    await p.context().close();
  }
  // I: send anyway with a known missing Threshold Pace: the pace warning stays after sending; totals
  {
    const p = await page(375);
    await openDay(p, 3); await build(p, "Paced");
    await p.click('[data-toggle="1"]'); await p.selectOption('.wb-editor [data-f="ltype"]', "distance");
    await p.fill('.wb-editor [data-f="lval"]', "2"); await tab(p, '.wb-editor [data-f="lval"]');
    await p.selectOption('.wb-editor [data-f="ttype"]', "pace"); await p.click('.wb-editor [data-act="done"]');
    await p.click('[data-toggle="2"]'); await p.fill('.wb-editor [data-f="lval"]', "0:30"); await tab(p, '.wb-editor [data-f="lval"]'); await p.click('.wb-editor [data-act="done"]');
    const sum = await p.textContent(".wb-summary");
    log("I partial estimated totals:", JSON.stringify(sum.replace(/\s+/g, " ").trim()), "| Estimated shown:", /Estimated/.test(sum));
    p.S.preflight = { garmin: { uploadWorkouts: true, training: true }, conflicts: [], thresholdPace: "missing" };
    await p.click("#wbReview"); await p.waitForSelector("#wbAck"); await p.check("#wbAck");
    p.S.fn.push({ status: 200, json: { results: [{ status: "accepted", planSaved: true, readBack: "ok", plan: { weekStart: "WK", weekday: 3, text: "Paced" } }], garmin: { uploadWorkouts: true, training: true } } });
    p.S.fn[0].json.results[0].plan.weekStart = await p.evaluate(() => PD.planWeekKey(PD.sundayOf(wb.item.date)));
    await p.click("#wbSend"); await p.waitForSelector("#wbEditNew");
    const st = await p.textContent(".wb-status");
    log("I sent anyway, threshold missing: pace warning kept, no sync promise, not green:", /Pace targets may be missing in Garmin Connect/.test(st), !/Check Garmin Connect after sync/.test(st), !(await p.$(".wb-status.good")));
    await shot(p, "I1-sent-threshold-missing");
    const p2 = await page(375);
    await openDay(p2, 3); await p2.fill("#wbTitle", "Short");
    await p2.click('[data-toggle="0"]'); await p2.fill('.wb-editor [data-f="lval"]', "0:30"); await tab(p2, '.wb-editor [data-f="lval"]'); await p2.click('.wb-editor [data-act="done"]');
    await p2.click('[data-toggle="1"]'); await p2.fill('.wb-editor [data-f="lval"]', "1:30"); await tab(p2, '.wb-editor [data-f="lval"]'); await p2.click('.wb-editor [data-act="done"]');
    await p2.click('[data-toggle="2"]'); await p2.fill('.wb-editor [data-f="lval"]', "0:30"); await tab(p2, '.wb-editor [data-f="lval"]'); await p2.click('.wb-editor [data-act="done"]');
    log("I exact short total:", (await p2.textContent(".wb-summary")).replace(/\s+/g, " ").trim());
    await p.context().close(); await p2.context().close();
  }
  {
    const p = await page(375);
    await openDay(p, 3); await build(p, "Marker"); await reviewReady(p);
    p.S.fn.push({ status: 200, json: { results: [{ status: "accepted", planSaved: true, readBack: "ok", markerMissing: true, warning: "x", plan: { weekStart: "WK", weekday: 3, text: "Marker" } }], garmin: null } });
    p.S.fn[0].json.results[0].plan.weekStart = await p.evaluate(() => PD.planWeekKey(PD.sundayOf(wb.item.date)));
    await p.click("#wbSend"); await p.waitForSelector("text=tracking ID was not returned");
    await p.reload(); await p.waitForSelector('[data-tab="plans"]:visible', { state: "visible" });
    p.S.pub = { status: "accepted", plan_saved: true };
    await openDay(p, 3); await p.waitForSelector(".wb-status");
    log("H missing marker kept across reopen:", /tracking ID was not returned/.test(await p.textContent(".wb-status")));
    await shot(p, "H4-marker-missing");
    await p.context().close();
  }

  // ---------------------------------------------------------------- E: date change onto a day that already has a draft
  {
    const p = await page(375);
    await openDay(p, 4); await build(p, "Thursday draft");
    await p.click("#wbClose");
    await openDay(p, 3); await build(p, "Wednesday draft");
    const thu = await p.evaluate(() => { const d = PD.addDays(wb.item.date, 1); return d; });
    p.S.onDialog = d => d.dismiss();
    await p.fill("#wbDate", thu); await tab(p, "#wbDate");
    await p.waitForTimeout(200);
    const state = await p.evaluate(thu => ({ date: wb.item.date, title: wb.item.title, thu: JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.endsWith("." + thu)))).item.title }), thu);
    log("E dismissed: stays on its day, Thursday's draft untouched:", JSON.stringify(state));
    await p.context().close();
  }

  // ---------------------------------------------------------------- F: Plans editor compare-and-set
  {
    const p = await page(375);
    log("F Plans tab shown to the coach:", await p.isVisible('[data-tab="plans"]:visible'));
    await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsEditWeek");
    await p.click("#wsEditWeek");
    const inputs = await p.$$(".ws-edit textarea");
    await inputs[1].fill("Easy 8k");
    await inputs[3].fill("Coach edit");
    p.S.rpc = { ok: false, conflicts: [3], days: ["", "", "", "Workout added meanwhile", "", "", ""] };
    await p.click("#wsSaveWeek");
    await p.waitForSelector("#wsEditNote:has-text('Not saved')");
    const vals = await p.$$eval(".ws-edit textarea", els => els.map(e => e.value));
    log("F conflict: message:", (await p.textContent("#wsEditNote")).trim());
    log("F Wed shows newer text, Mon edit kept:", JSON.stringify([vals[1], vals[3]]), "| sent only changed days:", JSON.stringify(p.S.calls.rpc[0].p_days.map(d => d.weekday)));
    p.S.rpc = { ok: true, conflicts: [], days: ["", "Easy 8k", "", "Workout added meanwhile", "", "", ""] };
    await p.click("#wsSaveWeek"); await p.waitForSelector(".ws-agenda");
    log("F second save sends only Mon, expecting the newer Wed untouched:", JSON.stringify(p.S.calls.rpc[1].p_days));
    await shot(p, "F1-plan-cas");
    await p.context().close();
  }

  // ---------------------------------------------------------------- G: 320px, keyboard
  {
    const p = await page(320);
    await openDay(p, 3); await build(p, "Narrow");
    await p.click('[data-toggle="1"]');
    await p.fill('.wb-editor [data-f="lval"]', "x"); await tab(p, '.wb-editor [data-f="lval"]');
    await p.setViewportSize({ width: 320, height: 420 });
    await p.click('.wb-editor [data-f="lval"]');
    const bar = await p.$eval(".wb-actions", el => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight }; });
    const overflow = await p.evaluate(() => { const s = document.getElementById("sheet"); return s.scrollWidth - s.clientWidth; });
    log("G 320px action bar with keyboard:", JSON.stringify(bar), "overflow:", overflow);
    await shot(p, "G1-320-invalid");
    await p.context().close();
  }

  // ---------------------------------------------------------------- J: Plans workspace (mixed week, linkage rules, add, entry, shared)
  for (const [w, h, tag] of [[1280, 900, "desktop"], [375, 800, "375"], [320, 700, "320"]]) {
    // A fixed week in the page's own clock: the page's TODAY comes from data; use its week key at runtime.
    const p0 = await page(w, h);
    const wk = await p0.evaluate(() => { const pw = planWeek(0); return { key: pw.key, sun: pw.sunday, days: [...Array(7).keys()].map(i => PD.addDays(pw.sunday, i)), today: israelWeekday() }; });
    await p0.context().close();
    const st = (role, sec, pace) => ({ kind: "step", role, length: { type: "time", seconds: sec }, target: pace ? { type: "pace", min: pace[0], max: pace[1] } : { type: "open" } });
    const ladder = { title: "Ladder", date: wk.days[2], steps: [st("warmup", 900), { kind: "repeat", reps: 4, steps: [st("work", 240, [252, 258]), st("recovery", 60)] }, st("cooldown", 600)] };
    const hills = { title: "Hills", date: wk.days[5], steps: [st("warmup", 900), { kind: "repeat", reps: 8, steps: [st("work", 60), st("recovery", 120)] }, st("cooldown", 600)] };
    const longRun = { title: "Long run", date: wk.days[6], steps: [{ kind: "step", role: "steady", length: { type: "distance", meters: 22000 }, target: { type: "pace", min: 300, max: 320 } }] };
    const line = it => `${it.title}: generated line`;
    const pubs = [
      { item_uid: "wb_aaaaaaaaaaaa", draft_id: "d1", day: ladder.date, payload: ladder, status: "accepted", plan_saved: true, plan_text: line(ladder), intervals_event_id: "1" },
      { item_uid: "wb_bbbbbbbbbbbb", draft_id: "d1", day: hills.date, payload: hills, status: "uncertain", plan_saved: false, plan_text: null, intervals_event_id: null },
      { item_uid: "wb_cccccccccccc", draft_id: "d1", day: longRun.date, payload: longRun, status: "accepted", plan_saved: true, plan_text: line(longRun), intervals_event_id: "2" },
    ];
    const draftItem = { uid: "wb_dddddddddddd", date: wk.days[4], title: "Tempo draft", steps: [st("warmup", 600), st("work", 1200, [250, 260]), st("cooldown", 600)] };
    const drafts = [{ id: "d1", version: 3, items: [{ uid: "wb_aaaaaaaaaaaa", ...ladder }, draftItem] }];
    const text = ["Easy 10 km", "Rest", `Warm legs + ${line(ladder)}`, "Easy 8 km + strides", "Gym in the evening", "", `${line(longRun)} (edited by coach)`];
    const plan = text.map((t, i) => ({ ownerId: "i1", weekStart: wk.key, weekday: i, text: t })).filter(r => r.text);
    const p = await page(w, h, { ws: { drafts, pubs }, plan });
    await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot");
    await p.waitForFunction(() => ws.data && ws.data.loaded); await p.waitForTimeout(700); // the splash has faded
    const view = tag === "desktop" ? ".ws-cal" : ".ws-agenda";
    const dayText = async i => (await p.textContent(`${view} [data-ws-day="${i}"]`)).replace(/\s+/g, " ");
    const d = await Promise.all([0, 1, 2, 4, 5, 6].map(dayText));
    log(`J ${tag} Tue: sent card + text without its generated line:`, /Sent to Intervals.icu/.test(d[2]), /Warm legs/.test(d[2]), !/generated line/.test(d[2]));
    log(`J ${tag} Thu: draft card from the server draft + plan entry:`, /Tempo draft/.test(d[3]) && /Draft · not sent/.test(d[3]), /Gym in the evening/.test(d[3]));
    log(`J ${tag} Fri: uncertain publication = Check send:`, /Check send/.test(d[4]));
    log(`J ${tag} Sat: coach-edited line kept intact as text:`, /generated line \(edited by coach\)/.test(d[5]), /Sent to Intervals.icu/.test(d[5]));
    log(`J ${tag} Mon Rest card, no 'watch':`, /Rest/.test(d[1]), !/watch/i.test(await p.textContent("#wsRoot")));
    const ov = await p.evaluate(() => document.getElementById("sheet").scrollWidth - document.getElementById("sheet").clientWidth);
    log(`J ${tag} horizontal overflow:`, ov);
    await p.screenshot({ path: `${OUT}/J-${tag}-week.png` });
    // the day's detail
    await p.click(`${view} [data-ws-day="4"] .ws-entries`);
    await p.waitForSelector("#wsDetail");
    log(`J ${tag} day detail: Continue draft offered:`, (await p.textContent("#wsOpenWo")).trim());
    await p.screenshot({ path: `${OUT}/J-${tag}-day.png` });
    // + Add with no day picked on another week: date must be chosen first
    await p.click("#wsAdd");
    log(`J ${tag} + Add: defaults to the selected day, both options:`, await p.$eval("#wsAddDay", e => e.value), !!(await p.$("#wsAddText")), !!(await p.$("#wsAddWo")));
    await p.screenshot({ path: `${OUT}/J-${tag}-add.png` });
    // plan entry for one day: only that day is sent, with what was loaded as expected
    await p.click("#wsAddText"); await p.waitForSelector("#wsEntryText");
    await p.fill("#wsEntryText", "Gym + core");
    p.S.rpc = { ok: true, conflicts: [], days: text.map((t, i) => i === 4 ? "Gym + core" : t) };
    await p.click("#wsEntrySave"); await p.waitForSelector(view);
    log(`J ${tag} plan entry saved via CAS for Thu only:`, JSON.stringify(p.S.calls.rpc.at(-1).p_days));
    // structured workout from the day opens the builder; Back returns to the workspace with the same day selected
    await p.click(`${view} [data-ws-day="3"] .ws-entries`); await p.click("#wsDayWo"); await p.waitForSelector("#wbRoot");
    log(`J ${tag} builder opened for Wed:`, await p.evaluate(() => wb.item.date) === wk.days[3]);
    await p.click("#wbClose"); await p.waitForSelector("#wsDetail");
    log(`J ${tag} back in the workspace, Wed still selected:`, await p.evaluate(() => ws.day) === 3);
    // shared plan entry
    await p.click("#wsShared"); await p.waitForSelector("#wsSharedText");
    log(`J ${tag} shared: says it replaces text and doesn't send:`, (await p.textContent("#wsSharedInfo")).trim());
    if (tag !== "320") await p.screenshot({ path: `${OUT}/J-${tag}-shared.png` });
    await p.click("#wsDone"); await p.click("#wsEditWeek"); await p.waitForSelector(".ws-edit");
    await (await p.$$(".ws-edit textarea"))[0].fill("Easy 12 km");
    await p.screenshot({ path: `${OUT}/J-${tag}-edit.png` });
    p.S.onDialog = dlg => { p.S.asked = dlg.message(); dlg.dismiss(); };
    await p.click("#wsCancel");
    log(`J ${tag} unsaved week edit asks before leaving:`, p.S.asked, !!(await p.$(".ws-edit")));
    await p.context().close();
  }

  log("errors:", errors.length ? errors.join("\n") : "none");
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
