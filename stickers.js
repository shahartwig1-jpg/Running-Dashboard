// Run stickers: transparent PNGs a runner copies and pastes over their own photo or story in another app
// (owner's scope, 2027-01-01). Nothing is drawn behind the content, and the image is cropped to it with a small
// transparent margin. Only real values are drawn: a metric the run doesn't have is left out, never shown as 0.
// Browser: drawSticker(spec) returns a canvas. Node (tests): kmSplits, alphaBounds, templatesFor.

const STICKER_TEMPLATES = [
  { id: "strip", name: "Strip" },   // metrics side by side
  { id: "hero", name: "Big distance" }, // distance large, the other metrics under it
  { id: "grid", name: "Grid" },     // metrics in two columns
  { id: "splits", name: "Splits" }, // pace of each full km (only when the run has a distance/time stream)
  { id: "badge", name: "Badge" },   // a ring with the distance
];

// Seconds taken for each full kilometre, from the run's distance and time streams (time interpolated at each
// 1000 m mark). Returns [] when the streams are missing, too short or broken, so the template is hidden.
function kmSplits(streams) {
  const d = streams?.distanceInMeters, t = streams?.timeInSeconds;
  if (!Array.isArray(d) || !Array.isArray(t) || d.length < 2 || d.length !== t.length) return [];
  const out = []; let mark = 1000, prevT = t[0];
  for (let i = 1; i < d.length; i++) {
    if (!(d[i] >= d[i - 1]) || !(t[i] > t[i - 1])) continue; // skip bad points rather than invent a split
    while (d[i] >= mark) {
      const f = (mark - d[i - 1]) / (d[i] - d[i - 1] || 1);
      const at = t[i - 1] + f * (t[i] - t[i - 1]);
      out.push(Math.round(at - prevT)); prevT = at; mark += 1000;
    }
  }
  return out.every(s => s > 90 && s < 1800) ? out : []; // 1:30-30:00 per km; anything else means broken data
}

// Bounding box of pixels that aren't fully transparent in RGBA data, or null when there are none.
function alphaBounds(data, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] > 0) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// Templates that can be drawn for this run: splits needs 2+ full km; the rest need a distance.
function templatesFor({ metrics, splits }) {
  const hasDist = metrics.some(m => m.key === "distance");
  return STICKER_TEMPLATES.filter(t => t.id === "splits" ? splits.length >= 2 : hasDist || t.id === "grid" || t.id === "strip");
}

const STK_FONT = '"Avenir Next Condensed", "Bahnschrift", "Arial Narrow", "Segoe UI", system-ui, -apple-system, Roboto, Helvetica, Arial, sans-serif';
const STK_RED = "#dc2626";
// The RunDash mark: the app's red square with the footprints icon (Lucide "footprints", as in the app bar).
const STK_FEET = ["M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0",
  "M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0", "M16 17h4", "M4 13h4"];

function drawSticker({ template, metrics, splits = [], ink = "white" }) {
  const W = 1600, H = 2400, canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const c = canvas.getContext("2d"); // never filled: the background stays transparent
  const INK = ink === "black" ? "#111111" : "#ffffff", SOFT = ink === "black" ? "rgba(17,17,17,.78)" : "rgba(255,255,255,.86)";
  const shadow = on => { // a soft halo keeps the letters readable on busy photos
    c.shadowColor = !on ? "transparent" : ink === "black" ? "rgba(255,255,255,.6)" : "rgba(0,0,0,.5)";
    c.shadowBlur = on ? 14 : 0; c.shadowOffsetY = on && ink !== "black" ? 3 : 0; };
  const font = (size, weight = 800, italic = false) => { c.font = `${italic ? "italic " : ""}${weight} ${size}px ${STK_FONT}`; };
  const text = (s, x, y, size, { weight = 800, color = INK, align = "left", italic = false, track = 0 } = {}) => {
    font(size, weight, italic); c.fillStyle = color; c.textAlign = align; c.textBaseline = "alphabetic";
    if ("letterSpacing" in c) c.letterSpacing = track + "px";
    c.fillText(s, x, y); const w = c.measureText(s).width;
    if ("letterSpacing" in c) c.letterSpacing = "0px";
    return w; };
  const width = (s, size, weight = 800, italic = false) => { font(size, weight, italic); return c.measureText(s).width; };
  const mark = (x, y, size) => { // red square + footprints + "RunDash"
    shadow(true); c.fillStyle = STK_RED; c.beginPath(); c.roundRect ? c.roundRect(x, y, size, size, size * .24) : c.rect(x, y, size, size); c.fill(); shadow(false);
    c.save(); c.translate(x + size * .14, y + size * .14); c.scale(size * .72 / 24, size * .72 / 24);
    c.strokeStyle = "#fff"; c.lineWidth = 2; c.lineCap = "round"; c.lineJoin = "round"; STK_FEET.forEach(p => c.stroke(new Path2D(p))); c.restore();
    shadow(true); text("RunDash", x + size * 1.28, y + size * .78, size * .8, { weight: 700 }); shadow(false); };
  const valueWithUnit = (m, x, y, size, align = "left", italic = true) => { // "5:12" big + "/km" smaller, as one block
    const uSize = size * .42, u = m.unit ? (m.unit.startsWith("/") ? m.unit : " " + m.unit) : "";
    const vw = width(m.value, size, 800, italic), uw = u ? width(u, uSize, 700) : 0, total = vw + uw;
    const x0 = align === "center" ? x - total / 2 : align === "right" ? x - total : x;
    text(m.value, x0, y, size, { italic }); if (u) text(u, x0 + vw, y, uSize, { weight: 700, color: SOFT });
    return total; };
  const P = 60; // drawing origin; the crop removes whatever isn't used
  const chosen = metrics.length ? metrics : [];
  shadow(true);

  if (template === "strip") {
    const size = 104;
    const valueWidth = m => width(m.value, size, 800, true) + (m.unit ? width(m.unit.startsWith("/") ? m.unit : " " + m.unit, size * .42, 700) : 0);
    const cols = chosen.map(m => Math.max(valueWidth(m), width(m.label.toUpperCase(), 26, 700) + 20));
    let x = P; const y = P + 110 + size * .8;
    chosen.forEach((m, i) => {
      valueWithUnit(m, x, y, size); text(m.label.toUpperCase(), x + 2, y + 50, 26, { weight: 700, color: SOFT, track: 4 });
      x += cols[i] + 64;
      if (i < chosen.length - 1) { shadow(false); c.fillStyle = SOFT; c.globalAlpha = .45; c.fillRect(x - 34, y - size * .72, 3, size * .72 + 56); c.globalAlpha = 1; shadow(true); }
    });
    mark(P, P, 64);
  } else if (template === "hero") {
    const dist = chosen.find(m => m.key === "distance"), rest = chosen.filter(m => m !== dist);
    let y = P + 64 + 40;
    mark(P, P, 56); shadow(true);
    if (dist) { text("DISTANCE", P + 4, y + 34, 28, { weight: 700, color: SOFT, track: 5 }); y += 34 + 250; valueWithUnit({ ...dist, unit: "km" }, P - 6, y, 300); y += 30; }
    let x = P;
    rest.forEach(m => { const by = y + 96; const w = valueWithUnit(m, x, by, 96); text(m.label.toUpperCase(), x + 2, by + 44, 24, { weight: 700, color: SOFT, track: 4 }); x += Math.max(w, width(m.label.toUpperCase(), 24, 700)) + 70; });
  } else if (template === "grid") {
    mark(P, P, 56); shadow(true);
    const colW = Math.max(...chosen.map(m => width(m.value, 96, 800, true) + (m.unit ? width(" " + m.unit, 40, 700) : 0)), 300) + 80;
    chosen.forEach((m, i) => {
      const x = P + (i % 2) * colW, y = P + 56 + 60 + Math.floor(i / 2) * 190;
      text(m.label.toUpperCase(), x + 2, y + 30, 26, { weight: 700, color: SOFT, track: 4 }); valueWithUnit(m, x, y + 30 + 100, 100);
      shadow(false); c.fillStyle = STK_RED; c.fillRect(x, y + 30 + 124, 56, 7); shadow(true);
    });
  } else if (template === "splits") {
    const dist = chosen.find(m => m.key === "distance") || metrics.find(m => m.key === "distance");
    const pace = metrics.find(m => m.key === "pace");
    mark(P, P, 56); shadow(true);
    let y = P + 56 + 92;
    text([dist && `${dist.value} km`, pace && `${pace.value} /km`].filter(Boolean).join("  ·  "), P, y, 72, { italic: true });
    const rows = splits.slice(0, 42), fastest = Math.min(...rows), slowest = Math.max(...rows);
    const barMax = 760, rowH = rows.length > 24 ? 40 : 54, fs = rows.length > 24 ? 28 : 34;
    y += 40;
    rows.forEach((s, i) => {
      const yy = y + i * rowH, frac = slowest === fastest ? 1 : .35 + .65 * (slowest - s) / (slowest - fastest);
      text(String(i + 1), P + 40, yy + fs, fs, { weight: 700, color: SOFT, align: "right" });
      shadow(false); c.fillStyle = s === fastest ? STK_RED : INK; c.globalAlpha = s === fastest ? 1 : .88;
      c.beginPath(); const bh = rowH * .56, bw = barMax * frac; c.roundRect ? c.roundRect(P + 62, yy + (rowH - bh) / 2 - 4, bw, bh, bh / 2) : c.rect(P + 62, yy + (rowH - bh) / 2 - 4, bw, bh); c.fill(); c.globalAlpha = 1; shadow(true);
      text(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`, P + 62 + barMax + 110, yy + fs, fs, { weight: 800, align: "right", italic: true });
    });
  } else if (template === "badge") {
    const dist = metrics.find(m => m.key === "distance"), R = 300, cx = P + R + 20, cy = P + R + 20;
    shadow(true); c.strokeStyle = STK_RED; c.lineWidth = 22; c.beginPath(); c.arc(cx, cy, R, 0, Math.PI * 2); c.stroke();
    c.strokeStyle = INK; c.lineWidth = 4; c.beginPath(); c.arc(cx, cy, R - 30, 0, Math.PI * 2); c.stroke();
    text("RUN", cx, cy - 120, 48, { weight: 800, align: "center", track: 12 });
    const v = dist ? dist.value : "", size = v.length > 5 ? 150 : 180;
    text(v, cx, cy + size * .34, size, { align: "center", italic: true });
    text("KM", cx, cy + size * .34 + 76, 48, { weight: 800, align: "center", track: 12 });
    const ms = 44, mw = ms * 1.28 + width("RunDash", ms * .8, 700); mark(cx - mw / 2, cy + R - 30 - 24 - ms - 10, ms);
  }
  shadow(false);
  return cropSticker(canvas);
}
// Crops a canvas to what's drawn on it, keeping a small transparent margin.
function cropSticker(canvas, M = 24) {
  const b = alphaBounds(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  if (!b) return canvas;
  const out = document.createElement("canvas");
  out.width = b.w + M * 2; out.height = b.h + M * 2;
  out.getContext("2d").drawImage(canvas, b.x, b.y, b.w, b.h, M, M, b.w, b.h);
  return out;
}

if (typeof module !== "undefined") module.exports = { kmSplits, alphaBounds, templatesFor, STICKER_TEMPLATES };
