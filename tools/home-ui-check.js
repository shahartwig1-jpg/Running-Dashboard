// Browser check of the runner's Home page on fake data (tools/ui-fixture.js).
// Run: node serve.js 8371 & then node tools/home-ui-check.js [screenshot dir]   (needs Playwright)
const { chromium } = require("playwright");
const { installFixture } = require("./ui-fixture");
const BASE = process.env.UI_BASE || "http://localhost:8371/";
const OUT = process.argv[2];

(async () => {
  const browser = await chromium.launch();
  const fails = [];
  const check = (ok, msg) => { console.log((ok ? "ok   " : "FAIL ") + msg); if (!ok) fails.push(msg); };
  for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 700 }, { width: 1280, height: 860 }]) {
    const ctx = await browser.newContext({ viewport: vp });
    await installFixture(ctx, { role: "runner" });
    const p = await ctx.newPage(); const errors = []; p.on("pageerror", e => errors.push(e.message));
    await p.goto(BASE); await p.waitForSelector("#homeView .hv-grid"); await p.waitForTimeout(300);
    const tag = `runner ${vp.width}px`, text = await p.textContent("#homeView");
    check(new URL(p.url()).searchParams.get("view") === "home", `${tag}: lands on Home`);
    for (const t of ["Last run", "Steps", "Heart-rate thresholds", "Aerobic", "Anaerobic", "Today's plan", "This week", "Last night"]) check(text.includes(t), `${tag}: shows "${t}"`);
    check(/171/.test(text) && /4:07/.test(text) && /≈150/.test(text), `${tag}: threshold numbers, pace and the estimate mark`);
    check(await p.$$eval(".hv-delta.up", x => x.length) === 2, `${tag}: both paces marked faster than the month before`);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
    check(!overflow, `${tag}: no sideways scrolling`);
    if (OUT) { await p.waitForTimeout(1800); await p.screenshot({ path: `${OUT}/home-${vp.width}.png`, fullPage: true }); }
    await p.click("#homeView [data-activity]"); await p.waitForTimeout(600);
    check(await p.evaluate(() => document.getElementById("overlay").style.display === "block"), `${tag}: last run opens the run page`);
    check(errors.length === 0, `${tag}: no page errors${errors.length ? " — " + errors.join(" | ") : ""}`);
    await ctx.close();
  }
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await installFixture(ctx, { role: "coach" });
  const p = await ctx.newPage(); await p.goto(BASE); await p.waitForSelector("#runnerFilters button"); await p.waitForTimeout(300);
  check(!new URL(p.url()).searchParams.get("view") && !(await p.isVisible('[data-tab="home"]')), "coach not linked to a runner: no Home tab, stays on This week");
  await browser.close();
  console.log(fails.length ? `${fails.length} FAILED` : "all passed");
  process.exit(fails.length ? 1 : 0);
})();
