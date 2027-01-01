// Nature backgrounds for the app, drawn procedurally on a canvas (fractal ridgelines, snow, haze, reflections, mist)
// and blurred lightly. No photos, no outside images. Output: JPEG at 720x1280.
// Run: node tools/nature-backgrounds.js <out dir>   (needs Playwright)
const { chromium } = require("playwright");
const OUT = process.argv[2] || ".";
const draw = () => {
  const W = 720, H = 1280;
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  // 1D fractal ridge (midpoint displacement), values 0..1.
  const ridge = (n, rough, s) => { seed = s; let a = [rnd(), rnd()]; let amp = 1;
    while (a.length < n) { const b = []; for (let i = 0; i < a.length - 1; i++) b.push(a[i], (a[i] + a[i + 1]) / 2 + (rnd() - .5) * amp); b.push(a[a.length - 1]); a = b; amp *= rough; }
    const mn = Math.min(...a), mx = Math.max(...a); return a.map(v => (v - mn) / (mx - mn)); };
  const mix = (c1, c2, t) => c1.map((v, i) => Math.round(v + (c2[i] - v) * t));
  const rgb = c => `rgb(${c[0]},${c[1]},${c[2]})`;
  function sky(ctx, stops) { const g = ctx.createLinearGradient(0, 0, 0, H); stops.forEach(([o, c]) => g.addColorStop(o, c)); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); }
  function glow(ctx, x, y, r, c) { const g = ctx.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, c); g.addColorStop(1, c.replace(/[\d.]+\)$/, "0)")); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); }
  // A mountain layer: ridge line between yTop and yBase, filled to `bottom`, optional snow above snowLine (0..1 of height).
  function range(ctx, { s, yTop, yBase, color, rough = .55, snow = 0, snowColor = [245, 248, 252], bottom = H, shade = 0 }) {
    const r = ridge(513, rough, s); const pts = r.map((v, i) => [i / (r.length - 1) * W, yBase - v * (yBase - yTop)]);
    ctx.beginPath(); ctx.moveTo(0, bottom); pts.forEach(p => ctx.lineTo(p[0], p[1])); ctx.lineTo(W, bottom); ctx.closePath(); { const g = ctx.createLinearGradient(0, yTop, 0, Math.min(bottom, yBase + 200)); g.addColorStop(0, rgb(mix(color, [255, 255, 255], .12))); g.addColorStop(1, rgb(mix(color, [0, 0, 0], .25 + shade))); ctx.fillStyle = g; } ctx.fill();
    if (false) { // a darker side on each slope facing right: gives the ridge volume
      ctx.save(); ctx.clip(); for (let i = 1; i < pts.length; i++) if (pts[i][1] > pts[i - 1][1]) { ctx.fillStyle = `rgba(0,0,0,${shade})`; ctx.fillRect(pts[i][0], pts[i][1], W / r.length + 1, bottom); } ctx.restore(); }
    if (snow) { ctx.save(); ctx.beginPath(); ctx.moveTo(0, bottom); pts.forEach(p => ctx.lineTo(p[0], p[1])); ctx.lineTo(W, bottom); ctx.closePath(); ctx.clip();
      const sl = yTop + (yBase - yTop) * snow; seed = s + 3;
      ctx.beginPath(); ctx.moveTo(0, yTop - 10); for (let x = 0; x <= W; x += 6) ctx.lineTo(x, sl + Math.sin(x / 23) * 14 + (rnd() - .5) * 26); ctx.lineTo(W, yTop - 10); ctx.closePath();
      const g = ctx.createLinearGradient(0, yTop, 0, sl + 30); g.addColorStop(0, rgb(snowColor)); g.addColorStop(1, rgb(mix(snowColor, color, .55))); ctx.fillStyle = g; ctx.fill(); ctx.restore(); }
    return pts;
  }
  function pines(ctx, yBase, count, h0, h1, color, s) { seed = s; ctx.fillStyle = color;
    for (let i = 0; i < count; i++) { const x = rnd() * W, h = h0 + rnd() * (h1 - h0), w = h * .28, y = yBase + rnd() * 20;
      ctx.beginPath(); ctx.moveTo(x, y - h); ctx.lineTo(x + w, y); ctx.lineTo(x - w, y); ctx.closePath(); ctx.fill(); } }
  function mist(ctx, y, h, c) { const g = ctx.createLinearGradient(0, y - h, 0, y + h); const z = c.replace(/[\d.]+\)$/, "0)"); g.addColorStop(0, z); g.addColorStop(.5, c); g.addColorStop(1, z); ctx.fillStyle = g; ctx.fillRect(0, y - h, W, 2 * h); }
  // Mirror everything above y into the area below, darker and rippled: a lake.
  function lake(ctx, y, tint) { const src = ctx.getImageData(0, 0, W, y); const off = document.createElement("canvas"); off.width = W; off.height = y; off.getContext("2d").putImageData(src, 0, 0);
    for (let row = 0; row < H - y; row++) { const sy = y - 1 - row * .9; if (sy < 0) break; const dx = Math.sin(row / 3.1) * (1 + row / 90); ctx.drawImage(off, 0, sy, W, 1, dx, y + row, W, 1); }
    ctx.fillStyle = tint; ctx.fillRect(0, y, W, H - y);
    for (let i = 0; i < 90; i++) { ctx.fillStyle = `rgba(255,255,255,${.04 + Math.random() * .06})`; ctx.fillRect(Math.random() * W, y + 10 + Math.random() * (H - y), 40 + Math.random() * 140, 2); } }

  const scenes = {
    snowpeak(ctx) { sky(ctx, [[0, "#3d6fa8"], [.45, "#a9c8e6"], [.62, "#e9eef2"]]); glow(ctx, 540, 260, 380, "rgba(255,250,235,.55)");
      range(ctx, { s: 3, yTop: 260, yBase: 720, color: [120, 138, 160], rough: .58, snow: .45, shade: .16 });
      range(ctx, { s: 9, yTop: 520, yBase: 860, color: [78, 96, 114], rough: .55, snow: .2, snowColor: [225, 232, 240], shade: .14 });
      mist(ctx, 860, 90, "rgba(235,242,248,.6)"); range(ctx, { s: 21, yTop: 830, yBase: 1020, color: [38, 58, 52], rough: .6 });
      pines(ctx, 1040, 140, 40, 120, "#1b2c27", 5); ctx.fillStyle = "#e8eef3"; ctx.fillRect(0, 1090, W, H); pines(ctx, 1180, 40, 120, 260, "#15211d", 8); },
    alpinelake(ctx) { sky(ctx, [[0, "#5b8fc4"], [.4, "#bcd6ec"], [.5, "#eef2f0"]]); glow(ctx, 200, 280, 300, "rgba(255,248,230,.5)");
      range(ctx, { s: 14, yTop: 250, yBase: 560, color: [126, 142, 164], snow: .5, shade: .15 });
      range(ctx, { s: 27, yTop: 430, yBase: 620, color: [70, 100, 96], rough: .5, shade: .1 }); pines(ctx, 640, 180, 24, 70, "#203a33", 12);
      lake(ctx, 650, "rgba(20,70,90,.35)"); },
    mistydawn(ctx) { sky(ctx, [[0, "#2e2f5e"], [.35, "#c76b6e"], [.5, "#f4b785"], [.62, "#f7d9b0"]]); glow(ctx, 360, 600, 300, "rgba(255,230,180,.8)");
      const layers = [[5, 420, 640, [165, 118, 140]], [8, 520, 740, [128, 88, 118]], [12, 620, 840, [96, 64, 96]], [18, 730, 960, [66, 44, 72]], [25, 860, 1100, [42, 28, 50]]];
      layers.forEach(([s, t, b, c], i) => { range(ctx, { s, yTop: t, yBase: b, color: c, rough: .5 }); mist(ctx, b + 10, 70, `rgba(250,205,170,${.5 - i * .07})`); }); },
    forestlake(ctx) { sky(ctx, [[0, "#7fa6c4"], [.35, "#d7e3e6"], [.45, "#eef0e6"]]);
      range(ctx, { s: 31, yTop: 330, yBase: 520, color: [110, 132, 130], rough: .5 }); mist(ctx, 520, 60, "rgba(240,244,240,.7)");
      range(ctx, { s: 35, yTop: 470, yBase: 580, color: [58, 86, 66], rough: .6 }); pines(ctx, 590, 260, 50, 150, "#223a2b", 17);
      lake(ctx, 600, "rgba(30,60,50,.3)"); },
    fjord(ctx) { sky(ctx, [[0, "#4a6c8c"], [.4, "#9fb8c8"], [.5, "#d9e1e3"]]);
      const L = ridge(257, .5, 41), R = ridge(257, .5, 43);
      ctx.fillStyle = "#56707a"; ctx.beginPath(); ctx.moveTo(0, 620); L.forEach((v, i) => ctx.lineTo(i / 256 * 330, 200 + (1 - v) * 80 + (i / 256) * 380)); ctx.lineTo(330, 620); ctx.closePath(); ctx.fill();
      ctx.fillStyle = "#4a626c"; ctx.beginPath(); ctx.moveTo(W, 620); R.forEach((v, i) => ctx.lineTo(W - i / 256 * 360, 170 + (1 - v) * 90 + (i / 256) * 400)); ctx.lineTo(W - 360, 620); ctx.closePath(); ctx.fill();
      range(ctx, { s: 45, yTop: 470, yBase: 600, color: [120, 140, 150], snow: .3, bottom: 620 }); mist(ctx, 560, 70, "rgba(230,236,238,.6)");
      lake(ctx, 620, "rgba(20,50,70,.3)"); },
    dunes(ctx) { sky(ctx, [[0, "#3f6ea3"], [.45, "#e8b98a"], [.55, "#f3d3a8"]]); glow(ctx, 520, 560, 260, "rgba(255,236,200,.8)");
      [[51, 560, 700, [214, 150, 96]], [53, 640, 820, [196, 126, 78]], [57, 760, 980, [172, 104, 62]], [59, 900, 1160, [140, 82, 50]]].forEach(([s, t, b, c]) => {
        const pts = range(ctx, { s, yTop: t, yBase: b, color: c, rough: .35 });
        void pts; }); },
  };
  const out = {};
  for (const [k, f] of Object.entries(scenes)) { const c = document.createElement("canvas"); c.width = W; c.height = H; f(c.getContext("2d")); out[k] = c.toDataURL("image/png"); }
  return out;
};
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 720, height: 1280 } });
  await p.setContent("<body style='margin:0'></body>");
  const imgs = await p.evaluate(draw);
  for (const [k, url] of Object.entries(imgs)) {
    await p.setContent(`<body style="margin:0;overflow:hidden"><img src="${url}" style="display:block;width:720px;height:1280px;filter:blur(9px) saturate(1.08);transform:scale(1.04)"></body>`);
    await p.waitForTimeout(100); await p.screenshot({ path: `${OUT}/bg-${k}.jpg`, type: "jpeg", quality: 80 });
  }
  await b.close(); console.log(Object.keys(imgs).length + " images");
})();
