// Accessibility check (axe-core, WCAG 2.1 A/AA rules) of the main screens on fake data (tools/ui-fixture.js).
// Run: node serve.js 8371 & then node tools/ui-a11y.js [report.json]   (needs Playwright and `npm i` for axe-core)
// Prints each rule that fails with how many elements, per screen; exits 1 when there are serious/critical issues.
const { chromium } = require("playwright");
const fs = require("fs");
const { installFixture } = require("./ui-fixture");
const AXE = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const BASE = process.env.UI_BASE || "http://localhost:8371/";

const SCREENS = [
  ["signedOut", "login", async () => {}],
  ["coach", "main", async () => {}],
  ["coach", "inbox", async p => { await p.click("#ibToggle"); await p.waitForTimeout(200); }],
  ["coach", "profile", async p => { await p.locator("[data-profile]:visible").first().click(); await p.waitForTimeout(500); }],
  ["coach", "activity", async p => { await p.click('[data-tab="runs"]:visible'); await p.locator("#feedCard .feed-item").first().click({ position: { x: 120, y: 90 } }); await p.waitForTimeout(800); }],
  ["coach", "plans-week", async p => { await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot"); }],
  ["coach", "builder", async p => { await p.click('[data-tab="plans"]:visible'); await p.waitForSelector("#wsRoot"); await p.click("#wsAdd"); await p.click("#wsAddWo"); await p.waitForSelector("#wbRoot"); }],
  ["coach", "runs", async p => { await p.click('[data-tab="runs"]:visible'); await p.waitForTimeout(300); }],
  ["coach", "races", async p => { await p.click('[data-tab="races"]:visible'); await p.waitForTimeout(300); }],
  ["coach", "account-menu", async p => { await p.click("#acctBtn"); await p.waitForTimeout(200); }],
  ["runner", "main", async () => {}],
  ["runner", "me", async p => { await p.evaluate(() => go("me")); await p.waitForTimeout(500); }],
  ["runner", "my-plan", async p => { await p.click('[data-tab="plan"]:visible'); await p.waitForTimeout(300); }],
];

(async () => {
  const browser = await chromium.launch();
  const report = [];
  let serious = 0;
  for (const theme of ["light", "dark"]) for (const [role, name, act] of SCREENS) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block", colorScheme: theme });
    await installFixture(ctx, { role });
    const p = await ctx.newPage();
    try {
      await p.goto(BASE);
      await p.waitForSelector(role === "signedOut" ? "#loginScreen" : ".appbar #acctBtn", { state: "visible", timeout: 15000 });
      await p.waitForTimeout(1200);
      await act(p);
      await p.addScriptTag({ content: AXE });
      const res = await p.evaluate(() => window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } }));
      for (const v of res.violations) {
        if (v.impact === "serious" || v.impact === "critical") serious += v.nodes.length;
        report.push({ theme, screen: `${role}/${name}`, rule: v.id, impact: v.impact, count: v.nodes.length, help: v.help, examples: v.nodes.slice(0, 3).map(n => n.target.join(" ")) });
        console.log(`${theme.padEnd(5)} ${`${role}/${name}`.padEnd(18)} ${String(v.impact).padEnd(8)} ${v.id} ×${v.nodes.length}: ${v.help}`);
      }
    } catch (e) { console.log(`${theme} ${role}/${name} FAILED: ${e.message.split("\n")[0]}`); }
    await ctx.close();
  }
  await browser.close();
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(report, null, 2));
  console.log(`${report.length} failing rule(s) across screens; ${serious} serious/critical element(s).`);
  process.exitCode = serious ? 1 : 0;
})();
