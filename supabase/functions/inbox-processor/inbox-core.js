// Workout Inbox processor rules (FEASIBILITY TEST): what the inbox-processor Edge Function would run
// between the scheduled Claude session and the database. The session reads the athlete's text or
// photo and proposes { item, questions, byFeel, note }; nothing is stored unless it passes here.
// db: { query(sql, params) -> { rows } } (pg or PGlite).
// Node (tests) loads workout-schema with require; the inbox-processor Edge Function (Deno) imports a copy
// of this file after workout-schema.js, which sets globalThis.WorkoutSchema.
const WS = typeof module === "object" && module.exports ? require("./workout-schema") : globalThis.WorkoutSchema;

// A date column may arrive as "YYYY-MM-DD" (PostgREST) or as a local-midnight Date (pg drivers).
const ymd = d => d instanceof Date
  ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  : String(d).slice(0, 10);

// Every step that has no pace must be either an explicit question to the coach or marked "by feel"
// with the words in the source that say so. A missing pace is never filled in or left silently open.
function checkResult(row, result) {
  const errors = [];
  const questions = Array.isArray(result.questions) ? result.questions : [];
  const byFeel = result.byFeel && typeof result.byFeel === "object" ? result.byFeel : {};
  for (const q of questions) {
    if (!q || typeof q.question !== "string" || !q.question.trim()) errors.push("a question has no text");
    if (q && q.excerpt != null && typeof q.excerpt !== "string") errors.push("question excerpt must be text");
  }
  const item = result.item || null;
  if (!item && !questions.length) errors.push("no draft and no question");
  if (item) {
    for (const e of WS.blockingErrors(item)) errors.push(`${e.path}: ${e.message}`);
    if (item.date !== ymd(row.requested_date)) errors.push(`date ${item.date} is not the requested date ${ymd(row.requested_date)}`);
    const asked = new Set(questions.map(q => q.step).filter(Boolean));
    const walk = (steps, prefix) => (steps || []).forEach((s, i) => {
      const path = `${prefix}${i}`;
      if (s.kind === "repeat") return walk(s.steps, `${path}.`);
      if (s.target?.type === "open" && !asked.has(path)) {
        const why = byFeel[path];
        if (typeof why !== "string" || !why.trim()) errors.push(`step ${path} (${s.role}) has no pace: ask, or quote the words that say it's by feel`);
      }
    });
    walk(item.steps, "");
  }
  return { errors, questions, status: questions.length ? "needs_answer" : "ready" };
}

async function claim(db, leaseMinutes = 15) {
  const { rows } = await db.query("select * from inbox_claim($1)", [leaseMinutes]);
  return rows[0] || null;
}

// -> { ok: true, row } or { ok: false, errors } (nothing stored).
async function submit(db, row, result) {
  const { errors, questions, status } = checkResult(row, result);
  if (errors.length) return { ok: false, errors };
  const { rows } = await db.query("select * from inbox_submit($1, $2, $3, $4, $5, $6)",
    [row.id, row.claim_token, status, result.item ? JSON.stringify(result.item) : null, JSON.stringify(questions), result.note || null]);
  return { ok: true, row: rows[0] };
}

async function release(db, row) { await db.query("select inbox_release($1, $2)", [row.id, row.claim_token]); }

// Coach: "Open in builder". The builder gets a fresh item (new uid) from the validated draft; sending
// stays the builder's Review -> workout-publish, unchanged.
function toBuilderItem(row) {
  if (row.status !== "ready" || !row.draft_item) throw new Error("not ready");
  const item = JSON.parse(JSON.stringify(row.draft_item));
  item.uid = WS.newUid();
  const errs = WS.blockingErrors(item);
  if (errs.length) throw new Error("draft no longer valid: " + errs.map(e => e.message).join("; "));
  return item;
}

const api = { checkResult, claim, submit, release, toBuilderItem, ymd };
if (typeof module === "object" && module.exports) module.exports = api;
else globalThis.InboxCore = api;
