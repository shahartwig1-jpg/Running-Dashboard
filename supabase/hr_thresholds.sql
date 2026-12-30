-- Monthly heart-rate thresholds per runner (hr-thresholds.js; written by the sync, read by the home page).
-- One row per runner per completed month. Run once in the Supabase SQL Editor, after groups.sql. Safe to run again.
create table if not exists public.hr_thresholds (
  "ownerId" text not null,
  month date not null,                 -- first day of the month (Israel time)
  "activityCount" integer not null,    -- runs in Supabase that month (the sync recomputes when this changes)
  runs integer not null,               -- of them, runs with heart rate
  lthr integer,                        -- anaerobic threshold, bpm (null = not enough data)
  "lthrPace" integer,                  -- sec/km at that heart rate
  aet integer,                         -- aerobic threshold, bpm
  "aetPace" integer,
  "aetMethod" text,                    -- 'decoupling' (from a steady run) or 'estimate' (LTHR - 10 %)
  "updatedAt" timestamptz not null default now(),
  primary key ("ownerId", month)
);
alter table public.hr_thresholds enable row level security;
drop policy if exists "read hr_thresholds of my group" on public.hr_thresholds;
create policy "read hr_thresholds of my group" on public.hr_thresholds for select to authenticated
  using (public.can_see_runner("ownerId"));
grant select on public.hr_thresholds to authenticated;
grant all on public.hr_thresholds to service_role;
