-- Self sign-up for group members only. Run once in the Supabase SQL Editor (after notifications.sql,
-- which creates runner_emails), then in Authentication > Sign In / Providers turn ON
-- "Allow new users to sign up" (and, so no confirmation email is needed, turn OFF "Confirm email").
--
-- The dashboard has a "Create account" form that calls Supabase's /auth/v1/signup. Without this
-- trigger anyone who finds the site could create an account and, once logged in, read the whole
-- group's data. With it, Postgres itself refuses any new account whose email is not already in
-- runner_emails (the coach adds a runner's email there when they join), so a request that skips the
-- page is refused too. Existing accounts are not affected: the trigger only runs on INSERT.
-- Note: an account the coach creates in the Supabase dashboard must also be in runner_emails now.
--
-- SECURITY DEFINER because runner_emails is readable only by service_role (see notifications.sql).

create or replace function public.signup_allowed_email()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.email is null or not exists (
    select 1 from public.runner_emails where lower(email) = lower(new.email)
  ) then
    raise exception 'signup_not_allowed: this email is not on the group list';
  end if;
  return new;
end;
$$;

revoke all on function public.signup_allowed_email() from public, anon, authenticated;

drop trigger if exists signup_allowed_email on auth.users;
create trigger signup_allowed_email
  before insert on auth.users
  for each row execute function public.signup_allowed_email();
