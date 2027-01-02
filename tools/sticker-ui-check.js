// Browser check for the run-share stickers (fake data): every layout draws a transparent, tightly cropped PNG,
// metric and lettering choices change it, the preview surface isn't in the image, copy reports success only after
// the write resolves, and a failed or missing clipboard shows Share/Download instead.
// Run: node serve.js 8371 & then node tools/sticker-ui-check.js [screenshot dir]
const { chromium } = require("playwright");
const { installFixture } = require("./ui-fixture");
const BASE = process.env.UI_BASE || "http://localhost:8371/";
const OUT = process.argv[2];
let fails = 0; const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) fails++; };

async function openRun(ctx, theme, vw = 390) {
  const p = await ctx.newPage(); const errors = []; p.on("pageerror", e => errors.push(e.message));
  await p.goto(BASE + "?view=runs"); await p.waitForTimeout(1800);
  await p.locator("[data-activity-id]:visible", { hasText: "Morning run" }).first().click(); await p.waitForSelector("#stk"); await p.waitForSelector("#stickerImg:not([hidden])");
  return { p, errors };
}
// Reads the sticker PNG back: size, corner alpha, share of transparent pixels, and whether the edges hug the content.
const inspect = p => p.evaluate(async () => {
  const img = document.getElementById("stickerImg"); await img.decode();
  const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
  const x = c.getContext("2d"); x.drawImage(img, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data;
  const a = (px, py) => d[(py * c.width + px) * 4 + 3];
  let clear = 0, minX = c.width, minY = c.height, maxX = 0, maxY = 0;
  for (let y = 0; y < c.height; y++) for (let xx = 0; xx < c.width; xx++) { if (a(xx, y) === 0) clear++; else { minX = Math.min(minX, xx); maxX = Math.max(maxX, xx); minY = Math.min(minY, y); maxY = Math.max(maxY, y); } }
  let lum = 0, n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200) { lum += d[i] + d[i + 1] + d[i + 2]; n++; }
  return { w: c.width, h: c.height, corners: [a(0, 0), a(c.width - 1, 0), a(0, c.height - 1), a(c.width - 1, c.height - 1)], clearShare: clear / (c.width * c.height),
    margins: [minX, minY, c.width - 1 - maxX, c.height - 1 - maxY], avgLum: n ? lum / n / 3 : 0 };
});

(async () => {
  const b = await chromium.launch();
  for (const theme of ["light", "dark"]) {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await ctx.addInitScript(t => { localStorage.setItem("runDashboardTheme", t); localStorage.removeItem("rdSticker"); }, theme);
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
    await installFixture(ctx, { role: "runner", home: "busy" });
    const { p, errors } = await openRun(ctx, theme);
    const tpls = await p.$$eval("#stkTpls [data-tpl]", bs => bs.map(x => x.dataset.tpl));
    check(["strip", "hero", "grid", "splits", "badge", "angels"].every(t => tpls.includes(t)), `${theme}: all layouts offered (${tpls.join(", ")})`);
    for (const t of tpls) {
      await p.click(`#stkTpls [data-tpl="${t}"]`); await p.waitForFunction(() => !document.getElementById("copyStickerBtn").disabled); await p.waitForTimeout(150);
      const r = await inspect(p);
      check(r.corners.every(v => v === 0) && r.clearShare > 0.3, `${theme} ${t}: transparent background and corners (${Math.round(r.clearShare * 100)}% clear, ${r.w}x${r.h})`);
      check(r.margins.every(m => m >= 10 && m <= 40), `${theme} ${t}: cropped tight to the content (margins ${r.margins.join("/")})`);
      if (theme === "light" && OUT) { await p.$eval("#stk", el => el.scrollIntoView()); await p.screenshot({ path: `${OUT}/sticker-${t}.png`, clip: await p.$eval("#stk", el => { const q = el.getBoundingClientRect(); return { x: q.x, y: Math.max(q.y, 0), width: q.width, height: Math.min(q.height, 600) }; }) }); }
    }
    // Lettering: black lettering is dark, white is light (the preview surface isn't in the file either way).
    await p.click('#stkTpls [data-tpl="strip"]'); await p.waitForFunction(() => !document.getElementById("copyStickerBtn").disabled);
    const white = await inspect(p);
    await p.click('#stkInk [data-ink="black"]'); await p.waitForTimeout(100); await p.waitForFunction(() => !document.getElementById("copyStickerBtn").disabled); await p.waitForTimeout(150);
    const black = await inspect(p);
    check(white.avgLum > 150 && black.avgLum < 110, `${theme}: white and black lettering (${Math.round(white.avgLum)} vs ${Math.round(black.avgLum)})`);
    for (const bg of ["light", "clear", "photo"]) { await p.click(`#stkBg [data-bg="${bg}"]`); await p.waitForTimeout(80); }
    const sameAfterBg = await inspect(p);
    check(sameAfterBg.w === black.w && sameAfterBg.h === black.h && Math.abs(sameAfterBg.avgLum - black.avgLum) < 1, `${theme}: preview background doesn't change the image`);
    // Metrics: turning on HR and elevation widens the strip; turning all but one off keeps one.
    await p.click('#stkInk [data-ink="white"]'); await p.waitForTimeout(100);
    const before = (await inspect(p)).w;
    for (const k of ["elev", "hr"]) await p.click(`#stkMetrics label:has(input[data-key="${k}"])`);
    await p.waitForTimeout(150); await p.waitForFunction(() => !document.getElementById("copyStickerBtn").disabled); await p.waitForTimeout(150);
    check((await inspect(p)).w > before, `${theme}: adding metrics adds them to the sticker`);
    for (const k of ["distance", "pace", "time", "elev", "hr"]) await p.click(`#stkMetrics label:has(input[data-key="${k}"])`).catch(() => {});
    check(await p.$$eval("#stkMetrics input:checked", x => x.length) >= 1, `${theme}: at least one metric stays on`);
    // Copy: success only after the write; the clipboard then holds a PNG.
    await p.click("#copyStickerBtn"); await p.waitForFunction(() => /Copied|Couldn't/.test(document.getElementById("stickerMsg").textContent));
    const msg = await p.textContent("#stickerMsg");
    const clip = await p.evaluate(async () => { try { const items = await navigator.clipboard.read(); return items[0]?.types || []; } catch (e) { return ["read failed: " + e.name]; } });
    check(/Copied/.test(msg) && clip.includes("image/png"), `${theme}: copy puts a PNG on the clipboard and then says Copied (${clip.join(",")})`);
    // Failure: a write that rejects shows the fallback, never "Copied".
    await p.evaluate(() => { navigator.clipboard.write = () => Promise.reject(new DOMException("denied", "NotAllowedError")); });
    await p.click("#copyStickerBtn"); await p.waitForTimeout(200);
    check(!/Copied/.test(await p.textContent("#stickerMsg")) && await p.isVisible("#dlStickerBtn"), `${theme}: a failed copy offers Download and doesn't claim success`);
    check(!(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth)), `${theme}: no sideways scroll`);
    if (OUT) { await p.$eval("#stk", el => el.scrollIntoView()); await p.screenshot({ path: `${OUT}/sticker-panel-${theme}.png` }); }
    check(errors.length === 0, `${theme}: no page errors ${errors.join(" | ")}`);
    await ctx.close();
  }
  // No image clipboard (older browsers): the copy button is hidden and Download shows from the start.
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(() => { delete window.ClipboardItem; window.ClipboardItem = undefined; });
  await installFixture(ctx, { role: "runner", home: "busy" });
  const { p } = await openRun(ctx, "light");
  await p.waitForTimeout(300);
  check(!(await p.isVisible("#copyStickerBtn")) && await p.isVisible("#dlStickerBtn"), "no image clipboard: Download offered, no copy button");
  await ctx.close(); await b.close();
  console.log(fails ? `${fails} failed` : "all passed"); process.exit(fails ? 1 : 0);
})();
