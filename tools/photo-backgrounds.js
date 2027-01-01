// Blurred "photo" backgrounds for the app: scenes drawn here as SVG illustrations (no photos, no outside images),
// blurred heavily so they read as a soft, out-of-focus picture. Output: JPEG files at 720x1280.
// Run: node tools/photo-backgrounds.js <out dir>   (needs Playwright)
const { chromium } = require("playwright");
const OUT = process.argv[2] || ".";
const W = 720, H = 1280;
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const bokeh = (n, colors, y0, y1, r0, r1, op = 0.7) => Array.from({ length: n }, () => `<circle cx="${(rnd() * W).toFixed(0)}" cy="${(y0 + rnd() * (y1 - y0)).toFixed(0)}" r="${(r0 + rnd() * (r1 - r0)).toFixed(0)}" fill="${colors[Math.floor(rnd() * colors.length)]}" opacity="${(op * (0.4 + rnd() * 0.6)).toFixed(2)}"/>`).join("");

const S = {
  // Running track in the morning: red lanes with white lines curving away, green infield, pale sky.
  track: `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9cc3e6"/><stop offset="1" stop-color="#f3e6d3"/></linearGradient></defs>
    <rect width="${W}" height="${H}" fill="url(#sky)"/>
    <rect y="360" width="${W}" height="120" fill="#4d7a45"/>${bokeh(14, ["#2f5a2c", "#6e9a5c"], 330, 420, 30, 70, 0.9)}
    <path d="M0 470 Q ${W / 2} 430 ${W} 470 L ${W} ${H} L 0 ${H} Z" fill="#c2452d"/>
    ${Array.from({ length: 9 }, (_, i) => `<path d="M ${-200 + i * 40} ${H} Q ${120 + i * 70} 700 ${W + 60} ${480 + i * 6}" stroke="#fff" stroke-width="${3 + i * 1.6}" fill="none" opacity=".85"/>`).join("")}
    <path d="M0 470 Q ${W / 2} 430 ${W} 470 L ${W} 560 Q ${W / 2} 520 0 560 Z" fill="#5c8c4d" opacity=".9"/>`,
  // Road at dawn: orange horizon, purple hills, a road running to the vanishing point, low sun.
  dawn: `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2b2d5c"/><stop offset=".45" stop-color="#d9675a"/><stop offset=".62" stop-color="#f6b26b"/></linearGradient>
    <radialGradient id="sun" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fff4d6"/><stop offset=".35" stop-color="#ffd58a"/><stop offset="1" stop-color="#ffb35c" stop-opacity="0"/></radialGradient></defs>
    <rect width="${W}" height="${H}" fill="url(#sky)"/><circle cx="${W * 0.55}" cy="720" r="260" fill="url(#sun)"/>
    <path d="M0 700 Q 160 600 330 690 T 720 650 L 720 820 L 0 820 Z" fill="#6b3f63"/><path d="M0 760 Q 220 700 420 770 T 720 740 L 720 840 L 0 840 Z" fill="#4a2c4f"/>
    <rect y="800" width="${W}" height="${H - 800}" fill="#2a2030"/>
    <path d="M ${W * 0.53} 800 L ${W * 0.57} 800 L ${W + 200} ${H} L ${-160} ${H} Z" fill="#3b3444"/>
    <path d="M ${W * 0.55} 805 L ${W * 0.55} 820 M ${W * 0.55} 850 L ${W * 0.552} 880 M ${W * 0.556} 930 L ${W * 0.56} 990 M ${W * 0.565} 1060 L ${W * 0.575} 1170" stroke="#ffd58a" stroke-width="6" opacity=".8"/>`,
  // Forest trail: deep greens, a lit path, light shafts through the trees.
  trail: `<rect width="${W}" height="${H}" fill="#1f3a26"/>${bokeh(40, ["#2f5d36", "#4f8a4a", "#173021", "#86b36a"], 0, 800, 40, 140, 0.9)}
    ${Array.from({ length: 7 }, (_, i) => `<rect x="${40 + i * 105 + rnd() * 30}" y="0" width="${18 + rnd() * 30}" height="${H}" fill="#14241a" opacity=".85"/>`).join("")}
    ${Array.from({ length: 4 }, (_, i) => `<path d="M ${200 + i * 120} 0 L ${260 + i * 120} 0 L ${420 + i * 90} ${H} L ${300 + i * 90} ${H} Z" fill="#f4eebc" opacity=".12"/>`).join("")}
    <path d="M ${W * 0.42} 760 Q ${W * 0.6} 900 ${W * 0.35} ${H} L ${W * 0.85} ${H} Q ${W * 0.8} 900 ${W * 0.5} 760 Z" fill="#b59a6a" opacity=".9"/>
    ${bokeh(30, ["#e8e2a4", "#cde3a0"], 100, 700, 6, 20, 0.8)}`,
  // Stadium at night: dark stands, floodlights glowing, green pitch.
  stadium: `<rect width="${W}" height="${H}" fill="#0d1424"/>
    ${[120, 360, 600].map(x => `<circle cx="${x}" cy="170" r="120" fill="#fff6dd" opacity=".35"/><circle cx="${x}" cy="170" r="50" fill="#fffaf0"/>`).join("")}
    <rect y="420" width="${W}" height="280" fill="#1b2438"/>${bokeh(70, ["#f87171", "#fbbf24", "#93c5fd", "#ffffff"], 430, 690, 4, 11, 0.55)}
    <path d="M0 720 L ${W} 720 L ${W} ${H} L 0 ${H} Z" fill="#1f6b3a"/>${Array.from({ length: 6 }, (_, i) => `<rect y="${720 + i * 95}" width="${W}" height="47" fill="#238043" opacity=".7"/>`).join("")}
    <path d="M ${-100} ${H} Q ${W / 2} 820 ${W + 100} ${H}" stroke="#ffffff" stroke-width="8" fill="none" opacity=".6"/>`,
  // City night run: warm street lights and teal shop light along a street, wet road reflections.
  city: `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0b1020"/><stop offset=".6" stop-color="#1b2140"/><stop offset="1" stop-color="#101322"/></linearGradient></defs>
    <rect width="${W}" height="${H}" fill="url(#sky)"/>
    ${Array.from({ length: 8 }, (_, i) => `<rect x="${i * 95 - 20}" y="${180 + rnd() * 260}" width="${80 + rnd() * 40}" height="${H}" fill="#161a30"/>`).join("")}
    ${bokeh(55, ["#fbbf24", "#f59e0b", "#fde68a", "#2dd4bf", "#f472b6"], 250, 760, 10, 46, 0.8)}
    <rect y="780" width="${W}" height="${H - 780}" fill="#0f1224"/>${bokeh(30, ["#fbbf24", "#2dd4bf", "#f472b6"], 820, 1240, 20, 60, 0.35)}`,
  // Seafront promenade at sunset: sea, warm sky, palm silhouettes, promenade.
  sea: `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7fb3d5"/><stop offset=".55" stop-color="#f7c59f"/><stop offset=".6" stop-color="#f2a477"/></linearGradient></defs>
    <rect width="${W}" height="${H}" fill="url(#sky)"/><circle cx="560" cy="650" r="90" fill="#fff1d0" opacity=".9"/>
    <rect y="700" width="${W}" height="240" fill="#3f7fa8"/>${Array.from({ length: 10 }, (_, i) => `<rect x="${rnd() * W}" y="${710 + i * 22}" width="${80 + rnd() * 160}" height="5" fill="#fde7c7" opacity=".5"/>`).join("")}
    <rect y="930" width="${W}" height="120" fill="#e8d2ac"/><rect y="1040" width="${W}" height="${H - 1040}" fill="#b8aa97"/>
    ${[60, 250, 520].map(x => `<path d="M ${x} 1060 Q ${x + 14} 820 ${x + 6} 600" stroke="#3b2f2a" stroke-width="16" fill="none"/>${[0, 1, 2, 3, 4].map(k => `<path d="M ${x + 6} 600 q ${-90 + k * 45} ${-20 + Math.abs(k - 2) * 20} ${-140 + k * 70} ${50 + Math.abs(k - 2) * 25}" stroke="#2f3a2c" stroke-width="16" fill="none" stroke-linecap="round"/>`).join("")}`).join("")}`,
};

(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: W, height: H } });
  for (const [k, body] of Object.entries(S)) {
    await p.setContent(`<html><body style="margin:0;overflow:hidden;background:#000"><div style="width:${W}px;height:${H}px;filter:blur(26px) saturate(1.1);transform:scale(1.12)">
      <svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${body}</svg></div></body></html>`);
    await p.screenshot({ path: `${OUT}/bg-${k}.jpg`, type: "jpeg", quality: 78 });
  }
  await b.close(); console.log(Object.keys(S).length + " images");
})();
