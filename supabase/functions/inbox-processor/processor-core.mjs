// inbox-processor request handling, kept apart from Deno so Node tests can run it with fakes.
// deps: { key, rpc(name, args), getRow(id), signUrl(path, seconds), checkResult(row, result), notify?(id) }
// The processor (a scheduled Claude session) can only: claim the oldest request, read its text or a
// 5-minute link to its file, store a validated draft or questions, or hand the request back.
// It never sends anything to Intervals.icu; the coach does that from the workout builder.

const enc = new TextEncoder();
export function sameKey(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const out = (status, body) => ({ status, body });

export async function handle(deps, { method, headerKey, body }) {
  if (!deps.key || deps.key.length < 24) return out(503, { error: "processor key is not set" }); // fails closed
  if (!sameKey(headerKey, deps.key)) return out(401, { error: "unauthorized" });
  if (method !== "POST") return out(405, { error: "POST only" });
  const action = body?.action;

  if (action === "claim") {
    const rows = await deps.rpc("inbox_claim", { lease_minutes: 15 });
    const r = Array.isArray(rows) ? rows[0] : rows;
    if (!r || !r.id) return out(200, { request: null });
    const request = { id: r.id, claim_token: r.claim_token, kind: r.kind, requested_date: String(r.requested_date).slice(0, 10) };
    if (r.kind === "text") request.text = r.body_text;
    else {
      try { request.file_url = await deps.signUrl(r.object_path, 300); }
      catch { await deps.rpc("inbox_release", { p_id: r.id, p_token: r.claim_token }); return out(502, { error: "could not open the file; request handed back" }); }
      request.file_type = r.kind; // "photo" or "pdf"
    }
    return out(200, { request });
  }

  const id = body?.id, token = body?.claim_token;
  if (!UUID.test(String(id)) || !UUID.test(String(token))) return out(400, { error: "id and claim_token are required" });

  if (action === "release") {
    await deps.rpc("inbox_release", { p_id: id, p_token: token });
    return out(200, { ok: true });
  }

  if (action === "submit") {
    const result = body?.result;
    if (!result || typeof result !== "object") return out(400, { error: "result is required" });
    const row = await deps.getRow(id);
    if (!row || (row.claim_token !== token && row.done_token !== token)) return out(409, { error: "claim lost" });
    let status, item = null, questions = [], note = typeof result.note === "string" ? result.note : null;
    if (result.declined === true) {
      if (!note || !note.trim()) return out(422, { errors: ["a declined request needs a note saying why"] });
      status = "declined";
    } else {
      const c = deps.checkResult(row, result);
      if (c.errors.length) return out(422, { errors: c.errors });
      status = c.status; item = result.item || null; questions = c.questions;
    }
    try {
      const saved = await deps.rpc("inbox_submit", { p_id: id, p_token: token, p_status: status, p_draft: item, p_questions: questions, p_note: note });
      const s = Array.isArray(saved) ? saved[0] : saved;
      const final = s?.status ?? status;
      // Tell the coach a workout is waiting. Best effort: a failed push never fails the submit.
      if ((final === "ready" || final === "needs_answer") && deps.notify) { try { await deps.notify(id); } catch { /* no push */ } }
      return out(200, { ok: true, status: final });
    } catch (e) {
      if (/claim lost/.test(String(e?.message))) return out(409, { error: "claim lost" });
      throw e;
    }
  }
  return out(400, { error: "action must be claim, submit or release" });
}
