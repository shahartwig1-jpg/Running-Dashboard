// Supabase Edge Function: the Workout Inbox processor's only door into the database.
// Called by a scheduled Claude session, never by the browser. The logic is in processor-core.mjs
// (tested in Node); workout-schema.js and inbox-core.js are copies of the repo-root files (a test
// fails if they drift). Deploy this whole folder with "Verify JWT" off: the function checks its own key.
//
// Secret (Dashboard -> Edge Functions -> Secrets), entered by the owner, never logged:
//   INBOX_PROCESSOR_KEY   a long random string; the caller sends it in the x-inbox-key header.
//                         Missing or short = every call is refused.
//   SYNC_SECRET           (already set for notify-push) lets this function ask notify-push to tell the coach.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically and never leave the function.

import "./workout-schema.js";
import "./inbox-core.js";
import { handle } from "./processor-core.mjs";

const IC = (globalThis as any).InboxCore;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BUCKET = "workout-inbox";
const TIMEOUT_MS = 10000;
const headers = { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, "Content-Type": "application/json" };

async function call(url: string, init: RequestInit = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { ...headers, ...(init.headers ?? {}) } });
  const text = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { msg = JSON.parse(text).message || msg; } catch { /* keep the status */ }
    throw new Error(msg);
  }
  return text ? JSON.parse(text) : null;
}

const deps = {
  key: (Deno.env.get("INBOX_PROCESSOR_KEY") ?? "").trim(),
  rpc: (name: string, args: unknown) => call(`${SUPABASE_URL}/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(args) }),
  getRow: async (id: string) => {
    const rows = await call(`${SUPABASE_URL}/rest/v1/workout_inbox?id=eq.${encodeURIComponent(id)}&select=id,requested_date,status,claim_token,done_token`);
    return rows?.[0] ?? null;
  },
  signUrl: async (path: string, seconds: number) => {
    const r = await call(`${SUPABASE_URL}/storage/v1/object/sign/${BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`, { method: "POST", body: JSON.stringify({ expiresIn: seconds }) });
    if (!r?.signedURL) throw new Error("no signed URL");
    return `${SUPABASE_URL}/storage/v1${r.signedURL}`;
  },
  checkResult: (row: unknown, result: unknown) => IC.checkResult(row, result),
  // Push to the coach's phone through notify-push (deployed as "rapid-task"), which looks the row up itself (only its id is sent).
  notify: async (id: string) => {
    const secret = (Deno.env.get("SYNC_SECRET") ?? "").trim().replace(/^["']|["']$/g, "").replace(/=+$/, "");
    if (!secret) return;
    await fetch(`${SUPABASE_URL}/functions/v1/rapid-task`, {
      method: "POST", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", "x-sync-secret": secret },
      body: JSON.stringify({ type: "inbox_ready", id }),
    });
  },
};

Deno.serve(async (req: Request) => {
  let body: unknown = null;
  if (req.method === "POST") { try { body = await req.json(); } catch { body = null; } }
  try {
    const r = await handle(deps, { method: req.method, headerKey: req.headers.get("x-inbox-key"), body });
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error("inbox-processor:", (e as Error)?.message ?? "error"); // no request content in logs
    return new Response(JSON.stringify({ error: "server error" }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});
