// Background ("wallpaper") prototypes for the app, rendered on the real Home screen with fake data.
// Each variant swaps only the page background (the --bg-pattern layer and the two top glows); cards stay as they are.
// Run: node serve.js 8371 & then node tools/wallpaper-prototypes.js <out dir>   (needs Playwright)
const { chromium } = require("playwright");
const { installFixture } = require("./ui-fixture");
const fs = require("fs");
const BASE = process.env.UI_BASE || "http://localhost:8371/";
const OUT = process.argv[2] || ".";

const svg = body => "url(\"data:image/svg+xml;base64," + Buffer.from(body).toString("base64") + "\")";
const f = n => n.toFixed(1);

// Topographic contours: closed, slightly wavy loops around three "hills".
function contours(stroke, op) {
  const hills = [[90, 170, 0.3], [330, 520, 1.7], [60, 760, 2.9]];
  let paths = "";
  for (const [cx, cy, ph] of hills) for (let r = 18; r <= 230; r += 17) {
    let d = "";
    for (let k = 0; k <= 72; k++) {
      const a = (k / 72) * Math.PI * 2;
      const rr = r * (1 + 0.16 * Math.sin(3 * a + ph + r / 60) + 0.07 * Math.sin(5 * a - ph));
      d += (k ? "L" : "M") + f(cx + rr * Math.cos(a)) + " " + f(cy + rr * 0.82 * Math.sin(a));
    }
    paths += `<path d="${d}Z"/>`;
  }
  return svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 900" preserveAspectRatio="xMidYMid slice"><g fill="none" stroke="${stroke}" stroke-width="0.9" opacity="${op}">${paths}</g></svg>`);
}
// Running-track lanes sweeping in from the lower right.
function track(stroke, op) {
  let p = "";
  for (let i = 0; i < 8; i++) { const r = 260 + i * 22; p += `<path d="M ${f(520 - r)} 1000 A ${r} ${r * 1.15} 0 0 1 ${f(520 + r * 0.2)} ${f(1000 - r * 1.12)}"/>`; }
  return svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 900" preserveAspectRatio="xMidYMax slice"><g fill="none" stroke="${stroke}" stroke-width="1.2" opacity="${op}">${p}</g></svg>`);
}
// A faint dot grid with one winding route across it, like a map.
function route(stroke, op, accent) {
  return svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 900" preserveAspectRatio="xMidYMid slice">
    <defs><pattern id="d" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="0.9" fill="${stroke}"/></pattern></defs>
    <rect width="400" height="900" fill="url(#d)" opacity="${op}"/>
    <path d="M -20 130 C 80 90 120 220 210 200 S 330 80 420 150 M -20 610 C 60 560 140 700 230 650 S 360 540 430 600" fill="none" stroke="${accent}" stroke-width="2" stroke-linecap="round" stroke-dasharray="1 7" opacity="${op * 3.2}"/></svg>`);
}
// Fine diagonal lines that fade toward the middle of the screen.
function speed(stroke, op) {
  let p = "";
  for (let i = -20; i < 40; i++) p += `<path d="M ${i * 22} 0 l 420 -180"/>`;
  return svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 900" preserveAspectRatio="xMidYMid slice">
    <defs><linearGradient id="m" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset=".45" stop-color="#fff" stop-opacity="0"/><stop offset=".8" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff" stop-opacity=".7"/></linearGradient>
    <mask id="k"><rect width="400" height="900" fill="url(#m)"/></mask></defs>
    <g mask="url(#k)" transform="translate(0 180)"><g stroke="${stroke}" stroke-width="0.8" opacity="${op}">${Array.from({ length: 6 }, (_, k) => `<g transform="translate(0 ${k * 180})">${p}</g>`).join("")}</g></g></svg>`);
}

const V = [
  { id: "current", name: "Current", note: "Today's faint waves and top glow (for comparison)", css: () => "" },
  { id: "contours", name: "Contours", note: "Topographic lines, like a trail map", css: dark => `--bg-pattern: ${contours(dark ? "#ffffff" : "#1c1917", dark ? 0.13 : 0.11)};` },
  { id: "track", name: "Track", note: "Running-track lanes from the corner", css: dark => `--bg-pattern: ${track(dark ? "#ffffff" : "#1c1917", dark ? 0.14 : 0.11)};` },
  { id: "route", name: "Route", note: "Map dot grid with a dotted route in the accent red", css: dark => `--bg-pattern: ${route(dark ? "#ffffff" : "#1c1917", dark ? 0.2 : 0.16, "#dc2626")};` },
  { id: "aurora", name: "Aurora", note: "No lines: soft warm light only", css: dark => `--bg-pattern: none; --bg-glow-1: ${dark ? "rgba(220,38,38,.16)" : "rgba(220,38,38,.09)"}; --bg-glow-2: ${dark ? "rgba(251,146,60,.12)" : "rgba(251,146,60,.10)"};`,
    extra: dark => `body::after { content: ""; position: fixed; inset: auto -20% -25% -20%; height: 60vh; pointer-events: none; z-index: -1; background: radial-gradient(closest-side, ${dark ? "rgba(244,63,94,.10)" : "rgba(244,63,94,.06)"}, transparent); }` },
  { id: "speed", name: "Speed", note: "Fine diagonal lines at the top and bottom edges", css: dark => `--bg-pattern: ${speed(dark ? "#ffffff" : "#1c1917", dark ? 0.13 : 0.11)};` },
];

(async () => {
  const browser = await chromium.launch();
  const shots = [];
  for (const theme of ["light", "dark"]) for (const v of V) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await ctx.addInitScript(t => localStorage.setItem("runDashboardTheme", t), theme);
    await installFixture(ctx, { role: "runner", home: "busy" });
    const p = await ctx.newPage();
    await p.goto(BASE); await p.waitForSelector("#homeView .hv-grid"); await p.waitForTimeout(2000);
    const sel = theme === "dark" ? ':root[data-theme="dark"]' : ":root";
    await p.addStyleTag({ content: `${sel} { ${v.css(theme === "dark")} } body { background-size: auto, auto, ${v.id === "current" ? "auto" : "cover"}, auto; } ${v.extra ? v.extra(theme === "dark") : ""}` });
    await p.waitForTimeout(300);
    const file = `wallpaper-${v.id}-${theme}.png`;
    await p.screenshot({ path: `${OUT}/${file}` });
    shots.push({ ...v, theme, file });
    await ctx.close();
  }
  // One board per theme, to compare side by side on a phone or laptop.
  for (const theme of ["light", "dark"]) {
    const cards = shots.filter(s => s.theme === theme).map(s => `<figure><img src="${s.file}" alt="${s.name}"><figcaption><b>${s.name}</b><span>${s.note}</span></figcaption></figure>`).join("");
    fs.writeFileSync(`${OUT}/wallpapers-${theme}.html`, `<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Backgrounds (${theme})</title>
<style>body{margin:0;padding:20px;font:14px system-ui;background:${theme === "dark" ? "#111" : "#eee"};color:${theme === "dark" ? "#eee" : "#111"}}
.g{display:flex;gap:18px;overflow-x:auto;scroll-snap-type:x mandatory}figure{margin:0;flex:0 0 280px;scroll-snap-align:start}img{width:280px;border-radius:22px;box-shadow:0 6px 24px #0004}
figcaption{padding:8px 4px}figcaption span{display:block;opacity:.7;font-size:12px}</style><h1>Background prototypes · ${theme}</h1><div class="g">${cards}</div>`);
  }
  await browser.close();
  console.log(shots.length + " screenshots");
})();
