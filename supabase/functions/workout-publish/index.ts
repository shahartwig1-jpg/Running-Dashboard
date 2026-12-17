// Supabase Edge Function: sends workouts from the dashboard's workout builder to Intervals.icu
// (and from there to the runner's watch, if their Garmin upload is on). Deployed for the owner-only pilot.
//
// The logic is in publish-core.mjs (tested in Node with mocks); this file only wires it to
// Supabase and Intervals.icu. workout-schema.js and plan-dates.js are copies of the files at
// the repo root (a test fails if they drift): deploy this whole folder, e.g.
//   supabase functions deploy workout-publish --no-verify-jwt
// ("Verify JWT" off: this function checks the caller's login itself, like notify-push, so the
// browser's CORS preflight isn't blocked).
//
// Secrets (Dashboard -> Edge Functions -> Secrets). Never sent to the browser, never logged:
//   INTERVALS_COACH_KEY   the coach's Intervals.icu API key
//   INTERVALS_ROUTES      JSON, the fixed list of runners this function may write to and how:
//                         { "<athlete id>": "coach" | "own" }. A runner not listed can't be sent to.
//   INTERVALS_OWN_KEYS    JSON { "<athlete id>": "<that runner's own key>" }, only for "own" routes,
//                         only with that runner's permission. Never used for anyone else.
//   WORKOUT_PUBLISH_PILOT JSON ["<athlete id>", ...]: the TEMPORARY allowlist for the controlled
//                         test. A runner must be in it AND in INTERVALS_ROUTES. Missing or empty
//                         = nobody can be sent to (fails closed). For the first test: the owner's
//                         own account only.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.

import "./workout-schema.js";
import "./plan-dates.js";
import { publish } from "./publish-core.mjs";

const WS = (globalThis as any).WorkoutSchema;
const PD = (globalThis as any).PlanDates;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const INTERVALS = "https://intervals.icu/api/v1";
// Every outside call is bounded, so one item never outlives its claim (CLAIM_SECONDS = 120).
const DB_TIMEOUT_MS = 10000, READ_TIMEOUT_MS = 10000, SEND_TIMEOUT_MS = 20000;

const secret = (name: string) => (Deno.env.get(name) ?? "").trim().replace(/^["']|["']$/g, "");
const parseJson = (name: string) => { try { return JSON.parse(secret(name) || "{}"); } catch { return {}; } };
const ROUTES: Record<string, string> = parseJson("INTERVALS_ROUTES");
const OWN_KEYS: Record<string, string> = parseJson("INTERVALS_OWN_KEYS");
const idList = (name: string) => { const v = parseJson(name); return new Set<string>(Array.isArray(v) ? v.filter((x: unknown) => typeof x === "string") : []); };
const PILOT = idList("WORKOUT_PUBLISH_PILOT");

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function sb(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    signal: AbortSignal.timeout(DB_TIMEOUT_MS),
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) { const e: any = new Error(`Supabase ${path.split("?")[0]} -> HTTP ${res.status}`); e.status = res.status; e.code = (() => { try { return JSON.parse(text).code; } catch { return null; } })(); throw e; }
  return text ? JSON.parse(text) : null;
}
const enc = encodeURIComponent;

async function getUser(token: string) {
  if (!token) return null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(DB_TIMEOUT_MS) });
  return res.ok ? res.json() : null;
}

// The only place a key is chosen: from the fixed server-side route of that athlete.
function keyFor(route: string, athleteId: string): string {
  if (!PILOT.has(athleteId) || ROUTES[athleteId] !== route) throw new Error("route mismatch");
  const key = route === "coach" ? secret("INTERVALS_COACH_KEY") : route === "own" ? OWN_KEYS[athleteId] : "";
  if (!key) throw new Error("no credential for this route");
  return key;
}
const auth = (key: string) => "Basic " + btoa("API_KEY:" + key);

const intervals = {
  async listEvents(route: string, athleteId: string, day: string) {
    const res = await fetch(`${INTERVALS}/athlete/${enc(athleteId)}/events?oldest=${day}&newest=${day}`, { headers: { Authorization: auth(keyFor(route, athleteId)) }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Intervals.icu events -> HTTP ${res.status}`);
    return await res.json();
  },
  // -> { ok, event } | { ok: false, definite: true (4xx: not created) | false (unknown), error }
  async createEvent(route: string, athleteId: string, event: unknown) {
    try {
      const res = await fetch(`${INTERVALS}/athlete/${enc(athleteId)}/events`, {
        method: "POST",
        headers: { Authorization: auth(keyFor(route, athleteId)), "Content-Type": "application/json" },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (res.ok) return { ok: true, event: await res.json() };
      const definite = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      return { ok: false, definite, error: `Intervals.icu answered HTTP ${res.status}` };
    } catch {
      return { ok: false, definite: false, error: "no answer from Intervals.icu" };
    }
  },
  // One event by id, with its workout_doc: used only to check a found event's structure (read-only).
  async getEvent(route: string, athleteId: string, eventId: string | number) {
    const res = await fetch(`${INTERVALS}/athlete/${enc(athleteId)}/events/${enc(String(eventId))}`, { headers: { Authorization: auth(keyFor(route, athleteId)) }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Intervals.icu event -> HTTP ${res.status}`);
    return await res.json();
  },
  // The runner's sport settings (read-only): the Run entry's threshold_pace decides whether pace targets reach Garmin Connect.
  async getSportSettings(route: string, athleteId: string) {
    const res = await fetch(`${INTERVALS}/athlete/${enc(athleteId)}/sport-settings`, { headers: { Authorization: auth(keyFor(route, athleteId)) }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Intervals.icu sport settings -> HTTP ${res.status}`);
    return await res.json();
  },
  async getAthlete(route: string, athleteId: string) {
    const res = await fetch(`${INTERVALS}/athlete/${enc(athleteId)}`, { headers: { Authorization: auth(keyFor(route, athleteId)) }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Intervals.icu athlete -> HTTP ${res.status}`);
    return await res.json();
  },
};

const db = {
  async getDraft(id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    return (await sb(`workout_drafts?id=eq.${id}&select=*`))[0] ?? null;
  },
  async getPublication(uid: string) {
    return (await sb(`workout_publications?item_uid=eq.${enc(uid)}&select=*`))[0] ?? null;
  },
  async insertPublication(row: Record<string, unknown>) {
    try {
      return (await sb("workout_publications", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) }))[0];
    } catch (e: any) {
      if (e.code === "23505") return null; // another call inserted this item first
      throw e;
    }
  },
  // Compare-and-set: take the row only if nobody holds a live claim and it isn't accepted.
  async claimPublication(uid: string, token: string, until: string, nowIso: string) {
    const free = enc(`(claimed_until.is.null,claimed_until.lt."${nowIso}")`);
    return (await sb(`workout_publications?item_uid=eq.${enc(uid)}&status=in.(pending,uncertain,failed,skipped_conflict)&or=${free}`, {
      method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ claim_token: token, claimed_until: until }),
    }))[0] ?? null;
  },
  // Writes only while still holding the claim; null = the claim was lost (expired and taken over).
  async updateClaimed(uid: string, token: string, patch: Record<string, unknown>) {
    return (await sb(`workout_publications?item_uid=eq.${enc(uid)}&claim_token=eq.${enc(token)}`, {
      method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch),
    }))[0] ?? null;
  },
  async countRecentAttempts(userId: string, since: Date) {
    const rows = await sb(`workout_publications?select=attempts,updated_at,workout_drafts!inner(owner_user_id)&workout_drafts.owner_user_id=eq.${userId}&updated_at=gte.${since.toISOString()}`);
    return rows.reduce((n: number, r: { attempts: number }) => n + (r.attempts || 0), 0);
  },
  // Atomic and once per publication (workout_builder.sql): returns that day's plan text now.
  async mergePlanLine(uid: string, line: string) {
    return await sb("rpc/wb_merge_plan_line", { method: "POST", body: JSON.stringify({ p_item_uid: uid, p_line: line }) });
  },
};

async function isCoach(email: string) {
  const rows = await sb(`roles?select=email&role=eq.coach`) as { email: string }[];
  return rows.some(r => r.email.toLowerCase() === email.toLowerCase());
}
const routeFor = (athleteId: string) =>
  PILOT.has(athleteId) && (ROUTES[athleteId] === "coach" || ROUTES[athleteId] === "own") ? ROUTES[athleteId] : null;

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const user = await getUser((req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""));
    const request = await req.json().catch(() => null);
    const out = await publish({ user, request, deps: { db, intervals, isCoach, routeFor, WS, PD, newToken: () => crypto.randomUUID() } });
    return json(out.body, out.status);
  } catch (e) {
    console.error("workout-publish failed:", (e as Error).message); // a message only: no keys, no upstream bodies
    // The outcome of a send may be unknown here: the page shows it as "check again", never as failed.
    return json({ error: "something went wrong on the server: the result is unknown; check again in a minute", code: "unknown" }, 500);
  }
});
