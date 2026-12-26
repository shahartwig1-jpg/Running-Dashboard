// Screenshots of every screen, coach and runner, at desktop and phone width, on fake data (tools/ui-fixture.js).
// Run: node serve.js 8371 & then node tools/ui-shots.js <out dir> [--only=<name substring>]   (needs Playwright)
// Each screen is a step; a step that fails is logged and the rest still run.
const { chromium } = require("playwright");
const fs = require("fs");
const { installFixture } = require("./ui-fixture");

const OUT = process.argv[2] || "ui-shots";
const ONLY = (process.argv.find(a => a.startsWith("--only=")) || "").slice(7);
const BASE = process.env.UI_BASE || "http://localhost:8371/";
const VIEWPORTS = [["desktop", 1280, 860], ["phone", 390, 844]];

const SCREENS = {
  signedOut: [
    ["login", async () => {}],
  ],
  coach: [
    ["main", async p => {}, { fullPage: true }],
    ["runs", async p => { await p.click('[data-tab="runs"]:visible'); await p.waitForTimeout(300); }, { fullPage: true }],
    ["races", async p => { await p.click('[data-tab="races"]:visible'); await p.waitForTimeout(300); }, { fullPage: true }],
    ["account-menu", async p => { await p.click("#acctBtn"); await p.waitForTimeout(200); }],
    ["runner-filter", async p => { await p.locator("#runnerFilters button").nth(1).click(); }, { fullPage: true }],
    ["runner-next-week", async p => { await p.locator("#runnerFilters button").nth(1).click(); await p.click("#weekNext"); await p.waitForTimeout(200); }, { fullPage: true }],
    ["profile", async p => { await p.locator("[data-profile]:visible").first().click(); await p.waitForTimeout(500); }],
    ["activity", async p => { await p.click('[data-tab="runs"]:visible'); await p.locator("#feedCard .feed-item").first().click({ position: { x: 120, y: 90 } }); await p.waitForTimeout(800); }],
    ["activity-with-plan", async p => { await p.click('[data-tab="runs"]:visible'); await p.locator("#runnerFilters button").nth(1).click(); await p.locator("#feedCard .feed-item").first().click({ position: { x: 120, y: 90 } }); await p.waitForSelector(".plan-for-day"); await p.waitForTimeout(600); }],
    ["plans-week", async p => { await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot"); }],
    ["plans-add", async p => { await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot"); await p.click("#wsAdd"); }],
    ["plans-edit-week", async p => { await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot"); await p.click("#wsEditWeek"); }],
    ["builder", async p => { await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot"); await p.click("#wsAdd"); await p.click("#wsAddWo"); await p.waitForSelector("#wbRoot"); }],
    ["inbox", async p => { await p.click("#ibToggle"); await p.waitForTimeout(200); }, { fullPage: true }],
    ["inbox-review", async p => { await p.click("#ibToggle"); await p.locator("[data-ib-review]").first().click(); await p.waitForSelector("#wbRoot"); await p.waitForTimeout(300); }],
    ["builder-review", async p => {
      await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot"); await p.click("#wsAdd"); await p.click("#wsAddWo"); await p.waitForSelector("#wbRoot");
      await p.fill("#wbTitle", "Tempo 8 km"); await p.click("#wbReview"); await p.waitForTimeout(600);
    }],
  ],
  runner: [
    ["main", async p => {}, { fullPage: true }],
    ["runs", async p => { await p.click('[data-tab="runs"]:visible'); await p.waitForTimeout(300); }, { fullPage: true }],
    ["my-profile", async p => { await p.click("#acctBtn"); await p.click("#myProfileBtn"); await p.waitForTimeout(500); }],
    ["next-week", async p => { await p.click("#weekNext"); await p.waitForTimeout(200); }, { fullPage: true }],
    ["my-plan", async p => { await p.click('[data-tab="plan"]:visible'); await p.waitForTimeout(300); }, { fullPage: true }],
    ["me", async p => { await p.evaluate(() => go("me")); await p.waitForTimeout(300); }],
    ["activity", async p => { await p.click('[data-tab="runs"]:visible'); await p.locator("#feedCard .feed-item").first().click({ position: { x: 120, y: 90 } }); await p.waitForTimeout(800); }],
  ],
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  let ok = 0, failed = 0;
  for (const [role, screens] of Object.entries(SCREENS)) {
    for (const [vp, width, height] of VIEWPORTS) {
      for (const [name, act, opts = {}] of screens) {
        const file = `${role}-${name}-${vp}`;
        if (ONLY && !file.includes(ONLY)) continue;
        const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: "block", locale: "en-US", timezoneId: "Asia/Jerusalem" });
        await installFixture(ctx, { role });
        const p = await ctx.newPage();
        p.on("dialog", d => d.dismiss());
        try {
          await p.goto(BASE);
          await p.waitForSelector(role === "signedOut" ? "#loginScreen" : ".appbar #acctBtn", { state: "visible", timeout: 15000 });
          await p.waitForTimeout(1200); // splash fade
          await act(p);
          await p.screenshot({ path: `${OUT}/${file}.png`, fullPage: !!opts.fullPage });
          ok++; console.log("ok  ", file);
        } catch (e) { failed++; console.log("FAIL", file, "-", e.message.split("\n")[0]); }
        await ctx.close();
      }
    }
  }
  await browser.close();
  console.log(`${ok} screenshot(s), ${failed} failed -> ${OUT}`);
})();
