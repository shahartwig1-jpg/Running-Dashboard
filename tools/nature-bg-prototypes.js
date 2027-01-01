// Nature version: lighter wash and more see-through cards so the scene shows. Home screen over each blurred scene (tools/photo-backgrounds.js), light and dark, fake data.
// The scene sits in a fixed layer under a semi-transparent wash; cards become frosted glass.
const { chromium } = require("playwright");
const { installFixture } = require("./ui-fixture");
const fs = require("fs");
const BASE = process.env.UI_BASE || "http://localhost:8371/";
const SRC = process.argv[2], OUT = process.argv[3] || ".";
const scenes = (process.env.SCENES || "track,dawn,trail,stadium,city,sea").split(",");
(async () => {
  const b = await chromium.launch();
  for (const theme of ["light", "dark"]) for (const s of scenes) {
    const img = "data:image/jpeg;base64," + fs.readFileSync(`${SRC}/bg-${s}.jpg`).toString("base64");
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await ctx.addInitScript(t => localStorage.setItem("runDashboardTheme", t), theme);
    await installFixture(ctx, { role: "runner", home: "busy" });
    const p = await ctx.newPage();
    await p.goto(BASE); await p.waitForSelector("#homeView .hv-grid"); await p.waitForTimeout(2000);
    const dark = theme === "dark";
    await p.addStyleTag({ content: `
      body { background: transparent !important; }
      body::before { content: ""; position: fixed; inset: 0; z-index: -2; background: url(${img}) center / cover no-repeat; }
      body::after { content: ""; position: fixed; inset: 0; z-index: -1; background: ${dark ? "linear-gradient(180deg, rgba(10,10,10,.12) 0, rgba(10,10,10,.30) 35%, rgba(10,10,10,.62))" : "linear-gradient(180deg, rgba(249,249,247,.08) 0, rgba(249,249,247,.28) 35%, rgba(249,249,247,.62))"}; }
      .card { background: ${dark ? "rgba(26,26,25,.62)" : "rgba(252,252,251,.66)"} !important; -webkit-backdrop-filter: blur(18px) saturate(1.3); backdrop-filter: blur(18px) saturate(1.3); }
      .hv-date, .hv-hi { text-shadow: 0 1px 12px ${dark ? "rgba(0,0,0,.6)" : "rgba(255,255,255,.9)"}; }
      .filters button { background: ${dark ? "rgba(26,26,25,.7)" : "rgba(252,252,251,.8)"}; -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); }` });
    await p.waitForTimeout(300);
    await p.screenshot({ path: `${OUT}/${process.env.PREFIX || "photo"}-${s}-${theme}.png` });
    await ctx.close();
  }
  await b.close(); console.log("done");
})();
