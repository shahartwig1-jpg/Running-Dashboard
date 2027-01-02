// Prototypes for the Home steps/sleep week charts (fake data). A is the real code; B and C are drawn into the
// page here for comparison only: B one combined week card, C A plus a "Sleeping heart rate" card.
const { chromium } = require("playwright");
const { installFixture } = require("./ui-fixture");
const OUT = process.argv[2] || ".";
(async () => {
  const b = await chromium.launch();
  for (const theme of ["light", "dark"]) for (const v of ["A", "B", "C"]) {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await ctx.addInitScript(t => localStorage.setItem("runDashboardTheme", t), theme);
    await installFixture(ctx, { role: "runner", home: "busy" });
    const p = await ctx.newPage(); await p.goto("http://localhost:8371/"); await p.waitForSelector("#homeView .hv-grid"); await p.waitForTimeout(1800);
    await p.evaluate(v => {
      const smalls = [...document.querySelectorAll("#homeView .hv-small")];
      const days = ["S", "M", "T", "W", "T", "F", "S"], steps = [11200, 8400, 9900, 7200, 12800, 6100, 6600], sleep = [7.1, 6.2, 7.6, 5.9, 6.8, 8.1, 6.5], shr = [54, 56, 53, 58, 55, 52, 57];
      if (v === "B") {
        smalls.forEach(c => c.querySelector(".hv-mini")?.remove());
        const mx = Math.max(...steps), ms = 9;
        const card = document.createElement("div"); card.className = "card hv-card hv-wide";
        card.innerHTML = `<div class="card-head"><h2 class="grow" style="font-size:14px">Steps and sleep, last 7 days</h2></div>
          <div style="display:flex;gap:8px;height:96px;margin-top:10px">${days.map((d, i) => `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:4px">
            <div style="flex:1;width:100%;display:flex;align-items:flex-end;gap:3px">
              <div style="flex:1;height:${steps[i] / mx * 100}%;border-radius:4px 4px 2px 2px;background:${i === 6 ? "var(--accent)" : "color-mix(in srgb, var(--accent) 30%, transparent)"}"></div>
              <div style="flex:1;height:${sleep[i] / ms * 100}%;border-radius:4px 4px 2px 2px;background:${i === 6 ? "#4f6bd8" : "color-mix(in srgb, #4f6bd8 35%, transparent)"}"></div></div>
            <span style="font-size:10px;color:var(--text-muted)">${d}</span></div>`).join("")}</div>
          <div style="display:flex;gap:16px;font-size:12px;color:var(--text-secondary);margin-top:8px"><span><b style="display:inline-block;width:10px;height:10px;border-radius:3px;background:var(--accent);vertical-align:-1px"></b> Steps · avg 8,900</span><span><b style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#4f6bd8;vertical-align:-1px"></b> Sleep · avg 6 h 52 m</span></div>`;
        smalls[1].after(card);
      }
      if (v === "C") {
        const mn = 50, mx = 60, W = 280, H = 56;
        const pts = shr.map((h, i) => [8 + i * (W - 16) / 6, H - 6 - (h - mn) / (mx - mn) * (H - 12)]);
        const card = document.createElement("div"); card.className = "card hv-card hv-wide";
        card.innerHTML = `<div class="card-head"><h2 class="grow" style="font-size:14px">Sleeping heart rate</h2><span class="pill">bpm</span></div>
          <div style="display:flex;align-items:flex-end;gap:14px"><div><span class="hv-big">57</span><span class="hv-meta">Last night · 7-night avg 55</span></div>
          <svg viewBox="0 0 ${W} ${H}" style="flex:1;height:${H}px"><line x1="0" x2="${W}" y1="${H - 6 - (55 - mn) / (mx - mn) * (H - 12)}" y2="${H - 6 - (55 - mn) / (mx - mn) * (H - 12)}" stroke="currentColor" stroke-opacity=".25" stroke-dasharray="3 4"/>
          <polyline points="${pts.map(q => q.join(",")).join(" ")}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round"/>${pts.map((q, i) => `<circle cx="${q[0]}" cy="${q[1]}" r="${i === 6 ? 4.5 : 3}" fill="${i === 6 ? "var(--accent)" : "var(--surface-1)"}" stroke="var(--accent)" stroke-width="2"/>`).join("")}</svg></div>
          <p class="sub" style="margin:8px 0 0;font-size:12px">A few beats above your usual can mean you're tired or getting sick. It's a hint, not a diagnosis.</p>`;
        smalls[1].after(card);
      }
    }, v);
    await p.addStyleTag({ content: ".bottomnav, .appbar { display: none !important; }" }); await p.waitForTimeout(200);
    const box = await p.evaluate(() => { const y0 = document.querySelector("#homeView .hv-small").getBoundingClientRect().top + scrollY; const y1 = document.getElementById("hvThresholds").getBoundingClientRect().top + scrollY; return { y: y0 - 12, h: y1 - y0 + 4 }; });
    await p.addStyleTag({ content: ".bottomnav, .appbar { display: none !important; }" });
    await p.screenshot({ path: `${OUT}/week-${v}-${theme}.png`, fullPage: true, clip: { x: 0, y: box.y, width: 390, height: box.h } });
    await ctx.close();
  }
  await b.close(); console.log("done");
})();
