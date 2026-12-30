// Browser check of the runner's Home page on fake data (tools/ui-fixture.js), with screenshots of each state.
// Run: node serve.js 8371 & then node tools/home-ui-check.js [screenshot dir]   (needs Playwright)
const { chromium } = require("playwright");
const { installFixture } = require("./ui-fixture");
const BASE = process.env.UI_BASE || "http://localhost:8371/";
const OUT = process.argv[2];

(async () => {
  const browser = await chromium.launch();
  const fails = [];
  const check = (ok, msg) => { console.log((ok ? "ok   " : "FAIL ") + msg); if (!ok) fails.push(msg); };
  const open = async (vp, opts, theme) => {
    const ctx = await browser.newContext({ viewport: vp });
    if (theme) await ctx.addInitScript(t => localStorage.setItem("runDashboardTheme", t), theme);
    await installFixture(ctx, { role: "runner", ...opts });
    const p = await ctx.newPage(); const errors = []; p.on("pageerror", e => errors.push(e.message));
    await p.goto(BASE); await p.waitForSelector("#homeView .hv-grid"); await p.waitForTimeout(300);
    return { ctx, p, errors };
  };
  const shot = async (p, name) => { if (OUT) { await p.waitForTimeout(1800); await p.screenshot({ path: `${OUT}/${name}.png`, fullPage: true }); } };

  for (const vp of [{ width: 320, height: 700 }, { width: 390, height: 844 }, { width: 1280, height: 860 }]) for (const theme of ["light", "dark"]) {
    const { ctx, p, errors } = await open(vp, { home: "busy" }, theme);
    const tag = `busy ${vp.width}px ${theme}`, text = await p.textContent("#homeView");
    check(new URL(p.url()).searchParams.get("view") === "home", `${tag}: lands on Home`);
    for (const t of ["Today", "Planned", "Completed", "Gym: legs and core", "Running, last 7 days", "Estimated thresholds", "Steps today", "7-day average", "Last night"]) check(text.includes(t), `${tag}: shows "${t}"`);
    check(await p.$$eval("#homeView .hv-label.done", x => x.length) === 2, `${tag}: two completed activities today (run + gym)`);
    check(await p.$$eval(".hv-bar", x => x.length) === 7 && await p.$$eval(".hv-bar.today", x => x.length) === 1, `${tag}: 7 bars, today highlighted`);
    check(/Rough estimate/.test(text) && /\w{3} \d+ run/.test(text), `${tag}: estimate labelled, evidence dates shown`);
    check(!/faster|slower|comparable|improv|declin/i.test(text) && !(await p.$("#hvThresholds .lucide-arrow-up, #hvThresholds .lucide-arrow-down, #hvThresholds svg[data-icon^=arrow]")), `${tag}: no fitness direction claimed`);
    check(!(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), `${tag}: no sideways scrolling`);
    await shot(p, `home-busy-${vp.width}-${theme}`);
    if (vp.width === 390 && theme === "dark") {
      // After paging My plan back a week, "Planned" on Home still opens this week.
      await p.evaluate(() => go("plan")); await p.waitForTimeout(200);
      await p.click('[data-mp="-1"]'); await p.waitForTimeout(200);
      await p.evaluate(() => go("home")); await p.waitForTimeout(300);
      await p.click('#homeView [data-go="plan"]'); await p.waitForTimeout(400);
      check(new URL(p.url()).searchParams.get("view") === "plan" && await p.evaluate(() => myPlanOffset === 0), `${tag}: Today's plan opens the current week`);
    }
    if (vp.width === 390 && theme === "light") {
      await p.click('#homeView [data-activity="fstr"]'); await p.waitForTimeout(600);
      check(await p.evaluate(() => document.getElementById("overlay").style.display === "block"), `${tag}: a completed activity opens its page`);
    }
    check(errors.length === 0, `${tag}: no page errors${errors.length ? " — " + errors.join(" | ") : ""}`);
    await ctx.close();
  }
  for (const vp of [{ width: 320, height: 700 }, { width: 390, height: 844 }]) {
    const { ctx, p, errors } = await open(vp, { home: "lowconf" }, "light");
    const t = await p.textContent("#hvThresholds"), tag = `low confidence ${vp.width}px`;
    check(/Low confidence/.test(t) && /no hard effort/.test(t), `${tag}: low-effort month labelled with its reason`);
    check(!/faster|slower|comparable/i.test(t), `${tag}: no fitness direction claimed`);
    check(/that effort/.test(t), `${tag}: a pace from the effort itself says so`);
    check(/Average of 3 days/.test(await p.textContent("#homeView")), `${tag}: steps average names the days it has`);
    check(/Rough estimate/.test(t) && /90% of anaerobic/.test(t), `${tag}: the estimate is labelled as a rough estimate`);
    check(!(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), `${tag}: no sideways scrolling`);
    await shot(p, `home-lowconf-${vp.width}-light`);
    check(errors.length === 0, `${tag}: no page errors`);
    await ctx.close();
  }
  {
    const { ctx, p, errors } = await open({ width: 390, height: 844 }, { home: "empty" }, "light");
    const text = await p.textContent("#homeView");
    for (const t of ["No plan for today", "Nothing recorded yet today", "No data yet", "No step data", "No sleep synced for last night", "Last run:"]) check(text.includes(t), `empty 390px: shows "${t}"`);
    check(!/faster|slower/.test(text), "empty 390px: no comparison without data");
    await shot(p, "home-empty-390-light");
    check(errors.length === 0, "empty 390px: no page errors");
    await ctx.close();
  }
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await installFixture(ctx, { role: "coach" });
    const p = await ctx.newPage(); await p.goto(BASE); await p.waitForSelector("#runnerFilters button"); await p.waitForTimeout(300);
    check(!new URL(p.url()).searchParams.get("view") && !(await p.isVisible('[data-tab="home"]')), "coach not linked to a runner: no Home tab, stays on the week");
    await ctx.close();
  }
  await browser.close();
  console.log(fails.length ? `${fails.length} FAILED` : "all passed");
  process.exit(fails.length ? 1 : 0);
})();
