// Builds ui-icons.js: the Lucide icons (https://lucide.dev, ISC license) the app uses, inlined as SVG strings.
// Only the names below are included, so the page loads a few KB instead of the whole set. No build step at run time.
// Run: npm i && node tools/ui-icons-build.js   (then commit ui-icons.js)
const fs = require("fs"), path = require("path");
const NAMES = [
  "arrow-left", "x", "calendar", "calendar-days", "plus", "pencil", "users", "user", "chevron-left", "chevron-right", "chevron-down",
  "trash-2", "copy", "arrow-up", "arrow-down", "house", "trophy", "flag", "footprints", "heart-pulse", "timer", "gauge",
  "moon", "sun", "bell", "log-out", "camera", "share-2", "clipboard-copy", "thumbs-up", "message-circle", "map", "activity",
  "check", "triangle-alert", "star", "ellipsis", "info", "bike", "waves", "dumbbell", "medal", "sparkles", "bed", "watch", "send", "mountain", "download",
];
const dir = path.join(path.dirname(require.resolve("lucide-static/package.json")), "icons");
const out = {};
for (const n of NAMES) {
  const svg = fs.readFileSync(path.join(dir, `${n}.svg`), "utf8");
  out[n] = svg.replace(/<!--[\s\S]*?-->/g, "").replace(/\s*\n\s*/g, "").match(/<svg[^>]*>([\s\S]*)<\/svg>/)[1];
}
const version = require("lucide-static/package.json").version;
fs.writeFileSync(path.join(__dirname, "..", "ui-icons.js"),
`// Lucide icons ${version} (ISC license, https://lucide.dev), built by tools/ui-icons-build.js. Do not edit by hand.
// icon("calendar", 18) returns an inline <svg> in the current text color, hidden from screen readers
// (the button or link around it carries the label).
const LUCIDE = ${JSON.stringify(out, null, 0).replace(/","/g, '",\n  "').replace(/^\{/, "{\n  ").replace(/\}$/, "\n}")};
function icon(name, size = 18) {
  return \`<svg class="ic" width="\${size}" height="\${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">\${LUCIDE[name] || ""}</svg>\`;
}
if (typeof module !== "undefined") module.exports = { LUCIDE, icon };
`);
console.log(`ui-icons.js: ${NAMES.length} icons from lucide-static ${version}`);
