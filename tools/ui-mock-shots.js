// Screenshots of the design mockups (docs/design/mockups) at desktop and phone width.
// Run: node serve.js 8371 & then node tools/ui-mock-shots.js docs/design/mockups/shots
const { chromium } = require("playwright");
const OUT = process.argv[2];
const SHOTS = [["login","runner"],["home","runner"],["runs","runner"],["activity","runner"],["profile","runner"],["races","coach"],["plans","coach"],["plans","runner"],["states","coach"]];
(async () => {
  const b = await chromium.launch();
  for (const [vp, w, h] of [["desktop", 1280, 860], ["phone", 390, 844]]) {
    const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: vp === "phone" ? 2 : 1 });
    const p = await ctx.newPage();
    for (const [s, role] of SHOTS) {
      await p.goto(`http://localhost:8371/docs/design/mockups/index.html?screen=${s}&role=${role}`);
      if (vp === "phone") await p.addStyleTag({ content: ".bottomnav{position:sticky!important}" }); await p.waitForTimeout(250);
      await p.screenshot({ path: `${OUT}/${s}-${role}-${vp}.png`, fullPage: true });
    }
    await ctx.close();
  }
  await b.close(); console.log("done");
})();
