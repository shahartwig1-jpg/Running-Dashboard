// Browser check of training groups on fake data: the coach switches groups, a runner sees only their own.
// Run: node serve.js 8371 & then node tools/groups-ui-check.js [screenshot dir]   (needs Playwright)
const { chromium } = require("playwright");
const { installFixture } = require("./ui-fixture");
const BASE = process.env.UI_BASE || "http://localhost:8371/";
const OUT = process.argv[2];

(async () => {
  const browser = await chromium.launch();
  const fails = [];
  const check = (ok, msg) => { console.log((ok ? "ok   " : "FAIL ") + msg); if (!ok) fails.push(msg); };
  const names = p => p.$$eval("#runnerFilters button", bs => bs.map(b => b.textContent.trim()).filter(t => t && t !== "Everyone" && t !== "All"));
  for (const [role, vp] of [["coach", { width: 1280, height: 860 }], ["coach", { width: 390, height: 844 }], ["runner", { width: 390, height: 844 }]]) {
    const ctx = await browser.newContext({ viewport: vp });
    await installFixture(ctx, { role, groups: true });
    const p = await ctx.newPage();
    const errors = []; p.on("pageerror", e => errors.push(e.message));
    await p.goto(BASE + "?view=week"); await p.waitForSelector("#runnerFilters button"); await p.waitForTimeout(400);
    const tag = `${role} ${vp.width}px`;
    const n1 = await names(p);
    check(await p.textContent("#brandSub") === "Main group", `${tag}: header shows the group name`);
    check(n1.some(t => /Dana/.test(t)) && !n1.some(t => /Noa|Tom/.test(t)), `${tag}: only Main group runners listed (${n1.join(", ")})`);
    const feed = async () => { await p.click('[data-tab="runs"]:visible'); await p.waitForTimeout(300); const t = await p.textContent("#feedCard"); await p.click('[data-tab="week"]:visible').catch(() => {}); return t; };
    const f1 = await feed();
    check(!/Noa G|Tom H/.test(f1), `${tag}: runs feed has no runs of the other group`);
    if (role === "coach") {
      await p.click("#acctBtn"); await p.waitForTimeout(150);
      check(await p.isVisible("#groupSelect"), `${tag}: group picker in the account menu`);
      if (OUT) await p.screenshot({ path: `${OUT}/groups-${tag.replace(" ", "-")}-menu.png` });
      await p.selectOption("#groupSelect", "g2"); await p.waitForTimeout(400);
      await p.keyboard.press("Escape").catch(() => {});
      const n2 = await names(p);
      check(await p.textContent("#brandSub") === "New trainees", `${tag}: header follows the picked group`);
      check(n2.some(t => /Noa/.test(t)) && !n2.some(t => /Dana/.test(t)), `${tag}: after switching, only New trainees listed (${n2.join(", ")})`);
      const f2 = await feed();
      check(/Noa G|Tom H/.test(f2) && !/Dana K/.test(f2), `${tag}: runs feed follows the picked group`);
      await p.reload(); await p.waitForSelector("#runnerFilters button"); await p.waitForTimeout(300);
      check(await p.textContent("#brandSub") === "New trainees", `${tag}: the picked group is remembered after reload`);
      if (OUT) await p.screenshot({ path: `${OUT}/groups-${tag.replace(" ", "-")}-g2.png`, fullPage: false });
    } else {
      await p.click("#acctBtn"); await p.waitForTimeout(150);
      check(!(await p.isVisible("#groupPick")), `${tag}: no group picker for a runner`);
      if (OUT) await p.screenshot({ path: `${OUT}/groups-${tag.replace(" ", "-")}.png` });
    }
    check(errors.length === 0, `${tag}: no page errors${errors.length ? " — " + errors.join(" | ") : ""}`);
    await ctx.close();
  }
  // Before groups.sql runs: no group_id, no groups table -> the app looks as before.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await installFixture(ctx, { role: "coach" });
  const p = await ctx.newPage(); const errors = []; p.on("pageerror", e => errors.push(e.message));
  await p.goto(BASE); await p.waitForSelector("#runnerFilters button"); await p.waitForTimeout(300);
  check(await p.textContent("#brandSub") === "Angels running group" && (await names(p)).length >= 6, "no groups yet: header and all runners as before");
  await p.click("#acctBtn"); check(!(await p.isVisible("#groupPick")), "no groups yet: no picker");
  check(errors.length === 0, "no groups yet: no page errors");
  await browser.close();
  console.log(fails.length ? `${fails.length} FAILED` : "all passed");
  process.exit(fails.length ? 1 : 0);
})();
