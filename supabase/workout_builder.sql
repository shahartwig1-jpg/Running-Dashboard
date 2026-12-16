-- Workout builder (A0): drafts the coach edits, and the record of each workout sent to
-- Intervals.icu. Run once in the Supabase SQL Editor, after roles.sql. NOT APPLIED YET:
-- needs the owner's approval.
--
-- Who may do what:
--   * a coach (roles table) creates and edits only their own drafts, from the page;
--   * nobody writes publications from the page: only the workout-publish Edge Function
--     (service_role) does, so a status or an Intervals event id can't be forged by a client;
--   * a coach reads the publications of their own drafts.
-- team_id is reserved for the later multi-coach platform. It is NOT a migration plan: that
-- will still need team membership, a backfill and cross-team isolation tests.

create table if not exists workout_drafts (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  team_id uuid,
  athlete_id text not null,                 -- runners.id (Intervals.icu athlete id)
  version integer not null default 1,       -- bumped by the trigger below on every change
  items jsonb not null,                     -- [workout-schema.js item], each with its own uid
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists workout_drafts_owner on workout_drafts (owner_user_id, updated_at desc);

-- The version is the server's, not the client's: publish binds to the exact version it read.
create or replace function workout_drafts_bump_version() returns trigger language plpgsql as $$
begin
  new.version := old.version + 1;
  new.updated_at := now();
  new.owner_user_id := old.owner_user_id;   -- a draft can't change hands
  new.created_at := old.created_at;
  return new;
end $$;
drop trigger if exists workout_drafts_version on workout_drafts;
create trigger workout_drafts_version before update on workout_drafts
  for each row execute function workout_drafts_bump_version();

create table if not exists workout_publications (
  id uuid primary key default gen_random_uuid(),
  draft_id uuid not null references workout_drafts(id) on delete restrict,
  draft_version integer not null,
  item_uid text not null,                   -- the item's uid, also sent to Intervals.icu as the event uid
  athlete_id text not null,
  day date not null,
  credential_route text not null,           -- which server-side key was used ("coach" or "own"); never the key
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'failed', 'uncertain', 'skipped_conflict')),
  intervals_event_id text,
  error text,                               -- short, no secrets, no upstream body
  plan_saved boolean not null default false, -- plan_history written (separately from the Intervals write)
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (item_uid)                         -- one publication per workout item, whatever the draft version
);
create index if not exists workout_publications_draft on workout_publications (draft_id);

alter table workout_drafts enable row level security;
alter table workout_publications enable row level security;

drop policy if exists "coach reads own drafts" on workout_drafts;
create policy "coach reads own drafts" on workout_drafts for select to authenticated
  using (owner_user_id = auth.uid());

drop policy if exists "coach creates own drafts" on workout_drafts;
create policy "coach creates own drafts" on workout_drafts for insert to authenticated
  with check (owner_user_id = auth.uid()
    and exists (select 1 from roles where email = (auth.jwt() ->> 'email') and role = 'coach'));

drop policy if exists "coach edits own drafts" on workout_drafts;
create policy "coach edits own drafts" on workout_drafts for update to authenticated
  using (owner_user_id = auth.uid()
    and exists (select 1 from roles where email = (auth.jwt() ->> 'email') and role = 'coach'))
  with check (owner_user_id = auth.uid());

drop policy if exists "coach deletes own unpublished drafts" on workout_drafts;
create policy "coach deletes own unpublished drafts" on workout_drafts for delete to authenticated
  using (owner_user_id = auth.uid()
    and not exists (select 1 from workout_publications p where p.draft_id = workout_drafts.id));

drop policy if exists "coach reads publications of own drafts" on workout_publications;
create policy "coach reads publications of own drafts" on workout_publications for select to authenticated
  using (exists (select 1 from workout_drafts d where d.id = draft_id and d.owner_user_id = auth.uid()));
-- Deliberately no insert/update/delete policy on workout_publications for authenticated.
