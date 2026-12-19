-- Workout Inbox (applied to production 2026-12-19 with the owner's approval). Additive: a new table, its functions and a private storage bucket; no existing table changes.
-- Athletes send a workout as text, a photo or a PDF for a chosen date. A processor (a scheduled Claude
-- session, through the inbox-processor Edge Function) turns it into a validated draft with Garmin
-- step types, or into questions for the coach. Nothing here sends anything to Intervals.icu: the
-- coach opens the draft in the workout builder and sends from its Review, as today.
-- Needs: runner_emails + my_runner_id() (profiles.sql), roles (roles.sql), wb_is_coach() (workout_builder.sql).

create table if not exists workout_inbox (
  id             uuid primary key default gen_random_uuid(),
  athlete_id     text not null,                       -- set by the trigger from the login, never by the client
  requested_date date not null,
  kind           text not null check (kind in ('text', 'photo', 'pdf')),
  body_text      text check (body_text is null or length(body_text) <= 4000),
  object_path    text check (object_path is null or object_path ~ '^[A-Za-z0-9_-]+/[A-Za-z0-9._-]{1,120}$'), -- private bucket "workout-inbox", "<athlete_id>/<file>"
  status         text not null default 'pending'
                 check (status in ('pending', 'processing', 'needs_answer', 'ready', 'in_builder', 'sent', 'declined')),
  claim_token    uuid,
  done_token     uuid,                                -- the claim that stored the result (makes a retried submit idempotent)
  claimed_at     timestamptz,
  version        integer not null default 1,
  questions      jsonb not null default '[]'::jsonb,  -- [{ id, step, question, excerpt }]
  draft_item     jsonb,                               -- workout-schema.js item, validated before it is stored
  processor_note text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  check ((kind = 'text' and body_text is not null and object_path is null)
      or (kind in ('photo', 'pdf') and object_path is not null))
);
create index if not exists workout_inbox_pending on workout_inbox (created_at) where status = 'pending';

-- On insert: the athlete is whoever is logged in; the row always starts pending; at most 5 waiting.
create or replace function workout_inbox_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare me text := my_runner_id();
begin
  if me is null then raise exception 'not linked to a runner' using errcode = '42501'; end if;
  new.athlete_id := me;
  new.status := 'pending'; new.claim_token := null; new.done_token := null; new.claimed_at := null; new.version := 1;
  new.questions := '[]'::jsonb; new.draft_item := null; new.processor_note := null;
  new.created_at := now(); new.updated_at := now();
  if new.kind in ('photo', 'pdf') and split_part(new.object_path, '/', 1) <> me then
    raise exception 'file must be in your own folder' using errcode = '42501';
  end if;
  if (select count(*) from workout_inbox where athlete_id = me and status in ('pending', 'processing')) >= 5 then
    raise exception 'too many requests waiting' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists workout_inbox_insert on workout_inbox;
create trigger workout_inbox_insert before insert on workout_inbox for each row execute function workout_inbox_before_insert();

-- The coach may only move a request to in_builder / sent / declined, and never rewrites what the
-- athlete sent or what the processor stored.
create or replace function workout_inbox_before_update() returns trigger
language plpgsql set search_path = public as $$
begin
  -- The processor functions below run as their owner (security definer); only app users are limited here.
  if current_user not in ('authenticated', 'anon') then return new; end if;
  if new.athlete_id <> old.athlete_id or new.requested_date <> old.requested_date or new.kind <> old.kind
     or new.body_text is distinct from old.body_text or new.object_path is distinct from old.object_path
     or new.draft_item is distinct from old.draft_item or new.questions <> old.questions
     or new.claim_token is distinct from old.claim_token or new.done_token is distinct from old.done_token then
    raise exception 'only the status can change here' using errcode = '42501';
  end if;
  if new.status not in ('in_builder', 'sent', 'declined') or old.status not in ('ready', 'needs_answer', 'in_builder') then
    raise exception 'status change not allowed: % -> %', old.status, new.status using errcode = '42501';
  end if;
  new.version := old.version + 1; new.updated_at := now();
  return new;
end $$;
drop trigger if exists workout_inbox_update on workout_inbox;
create trigger workout_inbox_update before update on workout_inbox for each row execute function workout_inbox_before_update();

alter table workout_inbox enable row level security;
drop policy if exists inbox_athlete_read on workout_inbox;
create policy inbox_athlete_read on workout_inbox for select to authenticated using (athlete_id = my_runner_id() or wb_is_coach());
drop policy if exists inbox_athlete_insert on workout_inbox;
create policy inbox_athlete_insert on workout_inbox for insert to authenticated with check (athlete_id = my_runner_id());
drop policy if exists inbox_athlete_delete on workout_inbox;
create policy inbox_athlete_delete on workout_inbox for delete to authenticated using (athlete_id = my_runner_id() and status = 'pending');
drop policy if exists inbox_coach_update on workout_inbox;
create policy inbox_coach_update on workout_inbox for update to authenticated using (wb_is_coach()) with check (wb_is_coach());
-- Supabase's default privileges give new tables ALL (TRUNCATE included, which skips RLS): grant only what the app needs.
revoke all on workout_inbox from authenticated, anon;
grant select, insert, delete on workout_inbox to authenticated;
grant update (status) on workout_inbox to authenticated;

-- ---------------------------------------------------------------- processor (service role only)
-- Claim the oldest pending request, or one whose lease ran out. One caller wins each row.
create or replace function inbox_claim(lease_minutes integer default 15) returns setof workout_inbox
language plpgsql security definer set search_path = public as $$
declare r workout_inbox;
begin
  select * into r from workout_inbox
   where status = 'pending' or (status = 'processing' and claimed_at < now() - make_interval(mins => lease_minutes))
   order by created_at limit 1 for update skip locked;
  if not found then return; end if;
  update workout_inbox set status = 'processing', claim_token = gen_random_uuid(), claimed_at = now(),
         version = version + 1, updated_at = now() where id = r.id returning * into r;
  return next r;
end $$;

-- Store the processor's result. The caller (inbox-core.js) has already validated draft_item with
-- workout-schema.js; here: the claim must still be ours and the result well formed.
create or replace function inbox_submit(p_id uuid, p_token uuid, p_status text, p_draft jsonb, p_questions jsonb, p_note text)
returns workout_inbox language plpgsql security definer set search_path = public as $$
declare r workout_inbox;
begin
  if p_status not in ('ready', 'needs_answer', 'declined') then raise exception 'bad status %', p_status; end if;
  if p_status = 'ready' and (p_draft is null or jsonb_array_length(coalesce(p_questions, '[]')) > 0) then
    raise exception 'ready needs a draft and no open questions';
  end if;
  if p_status = 'needs_answer' and jsonb_array_length(coalesce(p_questions, '[]')) = 0 then
    raise exception 'needs_answer needs at least one question';
  end if;
  update workout_inbox set status = p_status, draft_item = p_draft, questions = coalesce(p_questions, '[]'),
         processor_note = left(p_note, 500), claim_token = null, done_token = p_token, version = version + 1, updated_at = now()
   where id = p_id and claim_token = p_token and status = 'processing'
  returning * into r;
  if not found then
    -- Already stored by an earlier call with the same token? Then this is a retry: answer the same.
    select * into r from workout_inbox where id = p_id and done_token = p_token;
    if not found then raise exception 'claim lost' using errcode = '40001'; end if;
  end if;
  return r;
end $$;

create or replace function inbox_release(p_id uuid, p_token uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update workout_inbox set status = 'pending', claim_token = null, claimed_at = null, version = version + 1, updated_at = now()
   where id = p_id and claim_token = p_token and status = 'processing';
end $$;

revoke all on function inbox_claim(integer), inbox_submit(uuid, uuid, text, jsonb, jsonb, text), inbox_release(uuid, uuid) from public, anon, authenticated;
grant execute on function inbox_claim(integer), inbox_submit(uuid, uuid, text, jsonb, jsonb, text), inbox_release(uuid, uuid) to service_role;

-- Storage: a PRIVATE bucket "workout-inbox" (photos and PDFs, up to 10 MB). Athletes upload only into
-- "<their runner id>/". No read policy for anyone: the processor and the coach view get short-lived
-- signed URLs from the Edge Function (service role).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('workout-inbox', 'workout-inbox', false, 10485760,
        array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'])
on conflict (id) do nothing;
drop policy if exists "workout inbox own upload" on storage.objects;
create policy "workout inbox own upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'workout-inbox' and (storage.foldername(name))[1] = public.my_runner_id());
