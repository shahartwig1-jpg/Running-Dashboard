-- Monthly heart-rate thresholds per runner (hr-thresholds.js; written by the sync, read by the home page).
-- One row per runner per completed month. Runners read their own group's rows (can_see_runner); only the sync writes. Run once in the Supabase SQL Editor, after groups.sql. Safe to run again.
create table if not exists public.hr_thresholds (
  "ownerId" text not null,
  month date not null,                 -- first day of the month (Israel time)
  "activityCount" integer not null,    -- runs in Supabase that month (the sync recomputes when this changes)
  runs integer not null,               -- of them, runs with heart rate
  lthr integer,                        -- anaerobic threshold, bpm (null = not enough data)
  "lthrPace" integer,                  -- sec/km at that heart rate
  aet integer,                         -- aerobic threshold, bpm
  "aetPace" integer,
  "aetMethod" text,                    -- 'decoupling' (observed, from a steady run) or 'estimate' (90 % of lthr, rough)
  "lthrDate" date,                     -- the run the anaerobic value came from (evidence shown on the card)
  "aetDate" date,                      -- the steady run the aerobic value came from (null for an estimate)
  "lthrConfidence" text,               -- 'ok' or 'low' (low: effort under 88 % of max HR, or no max HR known)
  "lthrReason" text,                   -- 'low_effort' or 'no_max_hr' when low
  "lthrPaceMethod" text,               -- 'fit' (speed-vs-HR line, inside the measured range) or 'observed'
  "aetPaceMethod" text,
  "aetConfidence" text,                -- 'ok' or 'low' (an estimate, or the anaerobic value it leans on is low)
  "sourceKey" text,                    -- formula version, max HR and the month's runs: a change means compute again
  "updatedAt" timestamptz not null default now(),
  primary key ("ownerId", month)
);
alter table public.hr_thresholds enable row level security;
drop policy if exists "read hr_thresholds of my group" on public.hr_thresholds;
-- Columns added after the first draft (no-op on a fresh table).
alter table public.hr_thresholds add column if not exists "lthrDate" date, add column if not exists "aetDate" date,
  add column if not exists "lthrConfidence" text, add column if not exists "lthrReason" text,
  add column if not exists "lthrPaceMethod" text, add column if not exists "aetPaceMethod" text,
  add column if not exists "aetConfidence" text, add column if not exists "sourceKey" text;
create policy "read hr_thresholds of my group" on public.hr_thresholds for select to authenticated
  using (public.can_see_runner("ownerId"));
-- Only the sync writes (service role). Logged-in users read, through the policy above; anonymous users get nothing.
revoke all on public.hr_thresholds from anon, authenticated, public;
grant select on public.hr_thresholds to authenticated;
grant all on public.hr_thresholds to service_role;
