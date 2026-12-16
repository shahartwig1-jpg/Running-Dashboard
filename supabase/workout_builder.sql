-- Workout builder (A0): drafts the coach edits, and the record of each workout sent to
-- Intervals.icu. Run once in the Supabase SQL Editor, after roles.sql. NOT APPLIED YET:
-- needs the owner's approval.
--
-- Who may do what:
--   * an active coach (roles table) creates, reads, edits and deletes only their own drafts;
--   * nobody writes publications from the page: only the workout-publish Edge Function
--     (service_role) does, so a status, a payload or an Intervals event id can't be forged;
--   * an active coach reads the publications of their own drafts;
--   * the Edge Function adds a published workout to plan_history only through
--     wb_merge_plan_line (atomic, once per publication), and the Plans editor, while the
--     builder is on, saves through wb_save_plan_days (compare-and-set), so neither can wipe
--     the other's text.
-- team_id is reserved for the later multi-coach platform. It is NOT a migration plan: that
-- will still need team membership, a backfill and cross-team isolation tests.

create or replace function wb_is_coach() returns boolean language sql stable as $$
  select exists (select 1 from roles where email = (auth.jwt() ->> 'email') and role = 'coach')
$$;

-- ---------------------------------------------------------------- drafts
create table if not exists workout_drafts (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  team_id uuid,
  athlete_id text not null,                 -- runners.id (Intervals.icu athlete id)
  version integer not null default 1,       -- set by the trigger below, never by the client
  items jsonb not null,                     -- [workout-schema.js item], each with its own uid
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists workout_drafts_owner on workout_drafts (owner_user_id, updated_at desc);

-- Bounded payload: an array of 1 to 14 items, at most 64 KB, each with a distinct well-formed uid.
create or replace function wb_check_items(items jsonb) returns void language plpgsql as $$
declare n int;
begin
  if jsonb_typeof(items) <> 'array' then raise exception 'items must be an array' using errcode = '22023'; end if;
  n := jsonb_array_length(items);
  if n < 1 or n > 14 then raise exception 'a draft holds 1 to 14 workouts' using errcode = '22023'; end if;
  if octet_length(items::text) > 65536 then raise exception 'draft too large' using errcode = '22023'; end if;
  if exists (select 1 from jsonb_array_elements(items) x
             where jsonb_typeof(x) <> 'object' or coalesce(x ->> 'uid', '') !~ '^wb_[0-9a-z]{8,40}$') then
    raise exception 'every workout needs a valid uid' using errcode = '22023';
  end if;
  if (select count(distinct x ->> 'uid') from jsonb_array_elements(items) x) <> n then
    raise exception 'duplicate workout uid in draft' using errcode = '22023';
  end if;
end $$;

-- The version is the server's, not the client's: publish binds to the exact version it read,
-- and the page saves with "version = what I loaded", so a change from another tab is never
-- overwritten silently.
create or replace function workout_drafts_guard() returns trigger language plpgsql as $$
begin
  perform wb_check_items(new.items);
  if tg_op = 'INSERT' then
    new.version := 1;
    new.created_at := now();
    new.updated_at := now();
  else
    new.version := old.version + 1;
    new.updated_at := now();
    new.owner_user_id := old.owner_user_id;   -- a draft can't change hands
    new.athlete_id := old.athlete_id;         -- nor runners
    new.created_at := old.created_at;
  end if;
  return new;
end $$;
drop trigger if exists workout_drafts_version on workout_drafts;
drop trigger if exists workout_drafts_guard on workout_drafts;
create trigger workout_drafts_guard before insert or update on workout_drafts
  for each row execute function workout_drafts_guard();

-- ---------------------------------------------------------------- publications
create table if not exists workout_publications (
  id uuid primary key default gen_random_uuid(),
  draft_id uuid not null references workout_drafts(id) on delete restrict,
  draft_version integer not null,
  item_uid text not null,                   -- the item's uid, also sent to Intervals.icu as the event uid
  athlete_id text not null,
  day date not null,
  credential_route text not null,           -- which server-side key was used ("coach" or "own"); never the key
  payload jsonb not null,                   -- the exact workout (date, title, steps) of the attempt; frozen once it may have reached Intervals.icu
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'failed', 'uncertain', 'skipped_conflict')),
  claim_token uuid,                         -- the call currently working on this row ...
  claimed_until timestamptz,                -- ... until then (a crashed call's claim expires)
  intervals_event_id text,
  error text,                               -- short, no secrets, no upstream body
  plan_saved boolean not null default false, -- plan_history written (separately from the Intervals write)
  plan_text text,                           -- the line that was added to the plan
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (item_uid)                         -- one publication per workout item, whatever the draft version
);
create index if not exists workout_publications_draft on workout_publications (draft_id);

-- Transitions that must never happen, whatever a (buggy or late) caller sends.
create or replace function workout_publications_guard() returns trigger language plpgsql as $$
begin
  if old.status = 'accepted' and new.status <> 'accepted' then
    raise exception 'an accepted workout stays accepted' using errcode = '23514';
  end if;
  if old.status in ('accepted', 'uncertain', 'pending') and new.payload is distinct from old.payload then
    raise exception 'the workout of an attempt that may have reached Intervals.icu is frozen' using errcode = '23514';
  end if;
  if old.intervals_event_id is not null and new.intervals_event_id is distinct from old.intervals_event_id then
    raise exception 'the Intervals.icu event id is set once' using errcode = '23514';
  end if;
  if old.plan_saved and not new.plan_saved then
    raise exception 'plan_saved is set once' using errcode = '23514';
  end if;
  new.item_uid := old.item_uid;
  new.athlete_id := old.athlete_id;
  new.draft_id := old.draft_id;
  new.credential_route := old.credential_route;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists workout_publications_guard on workout_publications;
create trigger workout_publications_guard before update on workout_publications
  for each row execute function workout_publications_guard();

-- ---------------------------------------------------------------- RLS
alter table workout_drafts enable row level security;
alter table workout_publications enable row level security;

drop policy if exists "coach reads own drafts" on workout_drafts;
create policy "coach reads own drafts" on workout_drafts for select to authenticated
  using (owner_user_id = auth.uid() and wb_is_coach());

drop policy if exists "coach creates own drafts" on workout_drafts;
create policy "coach creates own drafts" on workout_drafts for insert to authenticated
  with check (owner_user_id = auth.uid() and wb_is_coach());

drop policy if exists "coach edits own drafts" on workout_drafts;
create policy "coach edits own drafts" on workout_drafts for update to authenticated
  using (owner_user_id = auth.uid() and wb_is_coach())
  with check (owner_user_id = auth.uid());

drop policy if exists "coach deletes own unpublished drafts" on workout_drafts;
create policy "coach deletes own unpublished drafts" on workout_drafts for delete to authenticated
  using (owner_user_id = auth.uid() and wb_is_coach()
    and not exists (select 1 from workout_publications p where p.draft_id = workout_drafts.id));

drop policy if exists "coach reads publications of own drafts" on workout_publications;
create policy "coach reads publications of own drafts" on workout_publications for select to authenticated
  using (wb_is_coach() and exists (select 1 from workout_drafts d where d.id = draft_id and d.owner_user_id = auth.uid()));
-- Deliberately no insert/update/delete policy on workout_publications for authenticated.

-- ---------------------------------------------------------------- plan_history, atomically
-- Same rule as publish-core.mjs mergePlanText: an empty or "Rest" day becomes the line; a day
-- that already has it stays; otherwise "existing + line".
create or replace function wb_merge_text(existing text, added text) returns text language sql immutable as $$
  select case
    when coalesce(btrim(existing), '') = '' or btrim(existing) ~* '^(rest|off|מנוחה|-|—)$' then added
    when position(added in btrim(existing)) > 0 then btrim(existing)
    else btrim(existing) || ' + ' || added
  end
$$;

-- One lock per runner-week, shared by both writers below.
create or replace function wb_lock_plan_week(p_owner text, p_week date) returns void language sql as $$
  select pg_advisory_xact_lock(hashtextextended('plan_history:' || p_owner || ':' || p_week::text, 0))
$$;

-- Called by the Edge Function (service_role only) after Intervals.icu accepted a workout.
-- Adds the publication's line to that runner's day once: the publication row is locked, and
-- plan_saved is set in the same transaction, so a retry or a concurrent call can't add it twice.
-- The week and day come from the publication, not from the caller. Returns the day's text now.
create or replace function wb_merge_plan_line(p_item_uid text, p_line text)
returns text language plpgsql security definer set search_path = public as $$
declare
  pub workout_publications%rowtype;
  week date;
  wd int;
  cur text;
  merged text;
begin
  select * into pub from workout_publications where item_uid = p_item_uid for update;
  if not found then raise exception 'no such publication' using errcode = 'P0002'; end if;
  if pub.status <> 'accepted' then raise exception 'only an accepted workout goes into the plan' using errcode = '23514'; end if;
  if coalesce(btrim(p_line), '') = '' or length(p_line) > 500 then raise exception 'bad plan line' using errcode = '22023'; end if;
  wd := extract(dow from pub.day)::int;              -- 0 = Sunday
  week := pub.day - wd - 1;                           -- the Saturday before that week's Sunday (plan-dates.js planWeekKey)
  perform wb_lock_plan_week(pub.athlete_id, week);
  select text into cur from plan_history where "ownerId" = pub.athlete_id and "weekStart" = week and weekday = wd;
  if pub.plan_saved then return cur; end if;
  merged := wb_merge_text(cur, p_line);
  insert into plan_history ("ownerId", "weekStart", weekday, text, "fetchedAt")
    values (pub.athlete_id, week, wd, merged, now())
    on conflict ("ownerId", "weekStart", weekday) do update set text = excluded.text, "fetchedAt" = excluded."fetchedAt";
  update workout_publications set plan_saved = true, plan_text = p_line where id = pub.id;
  return merged;
end $$;
revoke all on function wb_merge_plan_line(text, text) from public, anon, authenticated;
grant execute on function wb_merge_plan_line(text, text) to service_role;

-- Called by the Plans editor while the builder is on: saves only the days the coach changed,
-- and only if each still holds what the editor loaded. Otherwise nothing is written and the
-- current week comes back, so the coach sees the newer text instead of overwriting it.
-- Security invoker: plan_history's own coach-only RLS still applies.
-- p_days: [{ "weekday": 0-6, "expected": "<text as loaded>", "text": "<new text>" }]
-- Returns { "ok": bool, "conflicts": [weekday...], "days": ["<text>" x 7] }.
create or replace function wb_save_plan_days(p_owner text, p_week date, p_days jsonb)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  d jsonb;
  cur text;
  bad int[] := '{}';
  out_days text[];
begin
  if not wb_is_coach() then raise exception 'only a coach can edit plans' using errcode = '42501'; end if;
  if jsonb_typeof(p_days) <> 'array' or jsonb_array_length(p_days) > 7 then raise exception 'bad days' using errcode = '22023'; end if;
  perform wb_lock_plan_week(p_owner, p_week);
  for d in select * from jsonb_array_elements(p_days) loop
    if coalesce(d ->> 'weekday', '') !~ '^[0-6]$' then raise exception 'bad weekday' using errcode = '22023'; end if;
    select text into cur from plan_history where "ownerId" = p_owner and "weekStart" = p_week and weekday = (d ->> 'weekday')::int;
    if coalesce(cur, '') <> coalesce(d ->> 'expected', '') then bad := bad || (d ->> 'weekday')::int; end if;
  end loop;
  if cardinality(bad) = 0 then
    insert into plan_history ("ownerId", "weekStart", weekday, text, "fetchedAt")
      select p_owner, p_week, (x ->> 'weekday')::int, x ->> 'text', now() from jsonb_array_elements(p_days) x
      on conflict ("ownerId", "weekStart", weekday) do update set text = excluded.text, "fetchedAt" = excluded."fetchedAt";
  end if;
  select array_agg(coalesce(p.text, '') order by g.wd) into out_days
    from generate_series(0, 6) g(wd)
    left join plan_history p on p."ownerId" = p_owner and p."weekStart" = p_week and p.weekday = g.wd;
  return jsonb_build_object('ok', cardinality(bad) = 0, 'conflicts', to_jsonb(bad), 'days', to_jsonb(out_days));
end $$;
revoke all on function wb_save_plan_days(text, date, jsonb) from public, anon;
grant execute on function wb_save_plan_days(text, date, jsonb) to authenticated;
