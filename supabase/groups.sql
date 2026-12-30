-- Training groups: each runner belongs to one group, and a runner can read only their own group's data.
-- Coaches (the roles table) read every group and switch between them in the app.
-- Run this once in the Supabase SQL Editor, after the other files. Safe to run again.
--
-- Every existing runner goes into the group "main". A new group is one row in `groups`; a new runner in it
-- is a `runners` row with that group_id (plus a `runner_emails` row so they can sign up). See SETUP.md.
--
-- The separation is in the database (row-level security), not only on screen: the policies below replace
-- the old "any logged-in user can read everything" ones, so the other group's rows never leave the server.

create table if not exists public.groups (
  id text primary key,
  name text not null,
  "createdAt" timestamptz not null default now()
);
alter table public.groups enable row level security;
insert into public.groups (id, name) values ('main', 'Angels running group') on conflict (id) do nothing;

-- Existing runners (and any runner the sync adds without a group) are in "main".
alter table public.runners add column if not exists group_id text not null default 'main' references public.groups (id);

-- Weekly highlights belong to the group they were written for; races are for every group unless a group is set.
alter table public.weekly_highlights add column if not exists group_id text references public.groups (id);
update public.weekly_highlights set group_id = 'main' where group_id is null;
alter table public.races add column if not exists group_id text references public.groups (id); -- null = every group

-- ---------- Helpers (SECURITY DEFINER: they read runner_emails / roles, which users can't read directly) ----------

create or replace function public.is_coach() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.roles where lower(email) = lower(auth.jwt() ->> 'email') and role = 'coach')
$$;

create or replace function public.my_group_id() returns text
language sql stable security definer set search_path = public as $$
  select r.group_id from public.runners r where r.id = public.my_runner_id()
$$;

create or replace function public.can_see_runner(owner text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_coach() or exists (
    select 1 from public.runners r where r.id = owner and r.group_id = public.my_group_id())
$$;

create or replace function public.can_see_activity(aid text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_coach() or exists (
    select 1 from public.activities a join public.runners r on r.id = a."ownerId"
    where a."activityId" = aid and r.group_id = public.my_group_id())
$$;

-- Likes, comments and race sign-ups are stored under the short login name (see author_names.sql).
create or replace function public.can_see_author(author text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_coach() or exists (
    select 1 from public.runner_emails e join public.runners r on r.id = e."ownerId"
    where lower(split_part(e.email, '@', 1)) = lower(author) and r.group_id = public.my_group_id())
$$;

-- The short-name -> runner map now lists only runners the caller may see.
create or replace function public.author_runners() returns table (author text, "ownerId" text)
language sql security definer stable set search_path = public as $$
  select lower(split_part(email, '@', 1)) as author, "ownerId" from public.runner_emails
  where public.can_see_runner("ownerId")
$$;

revoke all on function public.is_coach(), public.my_group_id(), public.can_see_runner(text),
  public.can_see_activity(text), public.can_see_author(text), public.author_runners() from public;
grant execute on function public.is_coach(), public.my_group_id(), public.can_see_runner(text),
  public.can_see_activity(text), public.can_see_author(text), public.author_runners() to authenticated;

-- ---------- Policies ----------

drop policy if exists "read groups" on public.groups;
create policy "read groups" on public.groups for select to authenticated
  using (public.is_coach() or id = public.my_group_id());
grant select on public.groups to authenticated;

drop policy if exists "authenticated can read runners" on public.runners;
drop policy if exists "read runners of my group" on public.runners;
create policy "read runners of my group" on public.runners for select to authenticated using (public.can_see_runner(id));

-- Tables keyed by runner ("ownerId").
do $$
declare t text;
begin
  foreach t in array array['activities', 'daily_steps', 'plan_history', 'profiles', 'records', 'runner_fitness', 'sleep'] loop
    if to_regclass('public.' || t) is null then continue; end if;
    execute format('drop policy if exists %I on public.%I', 'authenticated can read ' || t, t);
    execute format('drop policy if exists %I on public.%I', 'read ' || t || ' of my group', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.can_see_runner("ownerId"))',
      'read ' || t || ' of my group', t);
  end loop;
end $$;

-- Tables keyed by run ("activityId"): reading, and adding a like / comment / photo, only on runs you can see.
do $$
declare t text;
begin
  foreach t in array array['activity_details', 'activity_photos', 'comments', 'likes', 'run_notes'] loop
    if to_regclass('public.' || t) is null then continue; end if;
    execute format('drop policy if exists %I on public.%I', 'authenticated can read ' || t, t);
    execute format('drop policy if exists %I on public.%I', 'read ' || t || ' of my group', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.can_see_activity("activityId"))',
      'read ' || t || ' of my group', t);
  end loop;
end $$;
drop policy if exists "authenticated can read photo metadata" on public.activity_photos;
alter policy "authenticated can add photo metadata" on public.activity_photos with check (public.can_see_activity("activityId"));
alter policy "authenticated can add comments" on public.comments with check (public.can_see_activity("activityId"));
alter policy "authenticated can add likes" on public.likes with check (public.can_see_activity("activityId"));
alter policy "authenticated can remove likes" on public.likes using (public.can_see_activity("activityId"));

-- Weekly highlights: your group's (approved ones, as before); a new one is filed under your group.
alter table public.weekly_highlights alter column group_id set default public.my_group_id();
alter policy "authenticated can read approved highlights" on public.weekly_highlights
  using (public.is_coach() or (status = 'approved' and group_id = public.my_group_id()));
alter policy "authenticated can submit highlights" on public.weekly_highlights
  with check (public.is_coach() or group_id = public.my_group_id());
-- weekly_highlight_photos' read policy looks the highlight up, so it follows the policy above.

-- Races: every group's races (group_id null) plus your own group's. Sign-ups: only names from your group.
alter policy "authenticated can read races" on public.races
  using (public.is_coach() or group_id is null or group_id = public.my_group_id());
alter policy "authenticated can read race_rsvps" on public.race_rsvps using (public.can_see_author("authorName"));
alter policy "authenticated can add race_rsvps" on public.race_rsvps
  with check (exists (select 1 from public.races r where r.id = "raceId"));
