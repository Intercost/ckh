-- ===========================================================================
-- migration_65_email_typo_guard.sql
--
-- Closes the "gmail.con" hole: JOB-4545 entered miracleimani1@gmail.con,
-- the format check accepted it, "Email sent" only meant the provider
-- accepted the request, and the candidate never received the interview
-- link. Three layers:
--
--   1. _sec_email_typo() - SQL mirror of js/emailcheck.js suggestionFor():
--      ONLY the specific known-typo domains/TLDs are flagged. Legitimate
--      unusual domains (name@school.ac.ke, company.cm, ...) pass.
--   2. _sec_guard_application_insert() - recreated verbatim from
--      migration_61 plus a typo check, so anon/authenticated inserts of
--      teacher_applications / admissions reject typo'd emails even when
--      the browser check is bypassed. Admins/service role still bypass.
--   3. admin_update_applicant_email() - owner/people admins can correct a
--      stored typo'd address; the change is logged to security_events
--      with old/new masked to first-2-chars + domain.
--
-- Also adds email_delivery_events (written by the resend-webhook Edge
-- Function using the service role; read by full/people admins) so the UI
-- can show "Bounced - check address" instead of implying delivery.
--
-- Idempotent. Run AFTER migration_64.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Typo detector (mirrors js/emailcheck.js EXACTLY - keep in sync)
-- ---------------------------------------------------------------------------

create or replace function public._sec_email_typo(p_email text)
returns boolean
language plpgsql immutable set search_path = public
as $$
declare
  v        text := lower(btrim(coalesce(p_email, '')));
  v_domain text;
  v_labels text[];
  v_n      int;
  v_tld    text;
  v_sld    text;
begin
  -- Domain = everything after the LAST '@'.
  v_domain := substring(v from '@([^@]+)$');
  if v_domain is null or v_domain = '' then
    return false;
  end if;

  -- Whole-domain misspellings -> intended domain (same list as
  -- TYPO_DOMAINS in js/emailcheck.js).
  if v_domain in (
    'gmial.com','gmai.com','gnail.com','gamil.com','gmil.com','gmal.com','gmaill.com',
    'yaho.com','yahooo.com',
    'hotmial.com','hotmal.com','hotmali.com','hotmil.com',
    'outlok.com',
    'iclod.com',
    'gmail.co','gmail.om','gmail.con','gmail.cm','gmail.cmo','gmail.comm',
    'gmail.vom','gmail.xom','gmail.ocm','gmail.c0m','gmail.co,m',
    'yahoo.co','yahoo.con','yahoo.cm',
    'hotmail.co','hotmail.con','hotmail.cm',
    'outlook.co','outlook.con','outlook.cm',
    'icloud.co','icloud.con','icloud.cm','aol.con'
  ) then
    return true;
  end if;

  v_labels := string_to_array(v_domain, '.');
  v_n := coalesce(array_length(v_labels, 1), 0);
  if v_n < 2 then
    return false;
  end if;
  v_tld := v_labels[v_n];
  v_sld := v_labels[v_n - 1];

  -- Bare TLD typos that are not real TLDs -> .com (any domain).
  if v_tld in ('con','cmo','vom','xom','comm','ocm','c0m') then
    return true;
  end if;

  -- "co,m" is never a real TLD.
  if v_tld = 'co,m' then
    return true;
  end if;

  -- ".cm" IS a real ccTLD (Cameroon): only flag it for known freemail
  -- providers so company.cm / school.cm style domains are untouched.
  if v_tld = 'cm' and v_sld in (
    'gmail','googlemail','yahoo','hotmail','outlook','live','msn',
    'icloud','me','mac','aol','proton','protonmail','mail','gmx'
  ) then
    return true;
  end if;

  return false;
end;
$$;

revoke all on function public._sec_email_typo(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Insert guard: migration_61 body + typo check (admin/service bypass kept)
-- ---------------------------------------------------------------------------

create or replace function public._sec_guard_application_insert()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_recent integer;
begin
  -- Trusted writers bypass every check: admins (any scope) and anything
  -- that is NOT an anon/authenticated API caller (service role, SQL
  -- editor, pg_cron - auth.role() is 'service_role' or NULL there).
  -- auth.uid() alone cannot be used: it is NULL for anonymous callers too.
  if public.is_admin()
     or coalesce(auth.role(), '') not in ('anon', 'authenticated') then
    return new;
  end if;

  -- ---- sanity checks (anon + authenticated non-admin) ----
  if new.name is null or length(btrim(new.name)) = 0 or length(new.name) > 200 then
    raise exception 'A valid name is required.';
  end if;
  if new.email is not null and (
       length(new.email) > 200
       or new.email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
     ) then
    raise exception 'A valid email address is required.';
  end if;

  -- Known-typo domains are rejected outright (same list as the browser
  -- helper). This is deliberately narrow: only listed typos fail.
  if new.email is not null and public._sec_email_typo(new.email) then
    perform public._sec_log('application_email_typo_blocked',
      jsonb_build_object('table', tg_table_name,
                         'email', left(lower(btrim(new.email)), 120)));
    raise exception 'That email address looks misspelled. Please check it and try again.';
  end if;

  if tg_table_name = 'admissions' then
    if new.status is distinct from 'pending'::application_status then
      raise exception 'Invalid application status.';
    end if;
    if new.admin_note is not null or new.reviewed_at is not null
       or new.deposit_paid is true or new.deposit_paid_at is not null
       or new.programme_id is not null or new.teacher_id is not null
       or new.agreement_accepted is true
       or new.agreement_accepted_at is not null
       or new.agreement_version is not null
       or new.agreement_signed_name is not null then
      raise exception 'Admin-only fields cannot be set on application.';
    end if;
    -- student_id links the application to a portal account. The signup flow
    -- sets it to the caller's OWN new auth id; pointing it at anyone else
    -- would let an applicant claim another person's record.
    if new.student_id is not null and new.student_id is distinct from auth.uid() then
      raise exception 'Invalid application.';
    end if;
  elsif tg_table_name = 'teacher_applications' then
    if new.status is distinct from 'pending'::application_status then
      raise exception 'Invalid application status.';
    end if;
    if new.admin_note is not null or new.reviewed_at is not null
       or new.interview_at is not null or new.interview_details is not null
       or new.interview_link is not null or new.waitlisted_at is not null
       or new.recommended_at is not null or new.recommended_by is not null
       or coalesce(new.info_request_count, 0) <> 0
       or coalesce(new.info_response_count, 0) <> 0
       or new.last_info_request_at is not null
       or new.last_info_response_at is not null
       or new.replied_seen_at is not null
       or new.teacher_id is not null
       or coalesce(new.admin_note_history, '[]'::jsonb) <> '[]'::jsonb then
      raise exception 'Admin-only fields cannot be set on application.';
    end if;
    if new.documents is not null
       and (jsonb_typeof(new.documents) <> 'array'
            or jsonb_array_length(new.documents) > 20) then
      raise exception 'Invalid documents payload.';
    end if;
  end if;

  -- Per-email rate limit: max 5 applications per email address per hour.
  if new.email is not null and length(btrim(new.email)) > 3 then
    if tg_table_name = 'admissions' then
      select count(*) into v_recent
      from public.admissions a
      where lower(coalesce(a.email, '')) = lower(btrim(new.email))
        and a.submitted_at > now() - interval '1 hour';
    else
      select count(*) into v_recent
      from public.teacher_applications t
      where lower(coalesce(t.email, '')) = lower(btrim(new.email))
        and t.submitted_at > now() - interval '1 hour';
    end if;
    if v_recent >= 5 then
      perform public._sec_log('application_insert_rate_limited',
        jsonb_build_object('table', tg_table_name, 'email', left(new.email, 120)));
      raise exception 'Too many applications from this email address. Please try again later.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_sec_guard_admissions_insert on public.admissions;
create trigger trg_sec_guard_admissions_insert
  before insert on public.admissions
  for each row execute function public._sec_guard_application_insert();

drop trigger if exists trg_sec_guard_teacher_apps_insert on public.teacher_applications;
create trigger trg_sec_guard_teacher_apps_insert
  before insert on public.teacher_applications
  for each row execute function public._sec_guard_application_insert();

-- ---------------------------------------------------------------------------
-- 3. Admin email correction (owner/people scopes only)
-- ---------------------------------------------------------------------------

create or replace function public.admin_update_applicant_email(
  p_application_id text,
  p_new_email      text
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_old text;
  v_new text;
begin
  if not public.is_admin_scope(array['full', 'people']) then
    return jsonb_build_object('ok', false, 'error', 'forbidden',
      'message', 'Only owner/people admins can change applicant emails.');
  end if;

  select email into v_old
  from public.teacher_applications
  where id = p_application_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  v_new := lower(btrim(coalesce(p_new_email, '')));
  if v_new = '' or length(v_new) > 200
     or v_new !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    return jsonb_build_object('ok', false, 'error', 'bad_email',
      'message', 'Enter a valid email address.');
  end if;
  -- Do not let the "fix" introduce another listed typo.
  if public._sec_email_typo(v_new) then
    return jsonb_build_object('ok', false, 'error', 'email_typo',
      'message', 'That address still looks misspelled - please check it.');
  end if;

  if v_old is not distinct from v_new then
    return jsonb_build_object('ok', true, 'unchanged', true);
  end if;

  update public.teacher_applications
  set email = v_new
  where id = p_application_id;

  -- Masked audit trail: first 2 chars of the local part + the domain.
  perform public._sec_log('applicant_email_changed', jsonb_build_object(
    'application_id', p_application_id,
    'old', case when v_old is null then null
                else left(v_old, 2) || '***@' || split_part(v_old, '@', 2) end,
    'new', left(v_new, 2) || '***@' || split_part(v_new, '@', 2)));

  return jsonb_build_object('ok', true);
end;
$$;

grant execute on function public.admin_update_applicant_email(text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Email delivery events (Resend webhook writes via service role)
-- ---------------------------------------------------------------------------

create table if not exists public.email_delivery_events (
  id         bigint generated always as identity primary key,
  email      text not null,
  email_id   text,
  event      text not null,
  detail     jsonb,
  created_at timestamptz not null default now()
);

create index if not exists email_delivery_events_email_idx
  on public.email_delivery_events (lower(email), created_at desc);

alter table public.email_delivery_events enable row level security;

-- Admin read only; the webhook inserts with the service role which
-- bypasses RLS, so there is deliberately no insert policy.
drop policy if exists "email_delivery_events_admin_read" on public.email_delivery_events;
create policy "email_delivery_events_admin_read" on public.email_delivery_events
  for select using (public.is_admin_scope(array['full', 'people']));

grant select on public.email_delivery_events to authenticated;

-- ---------------------------------------------------------------------------
-- 5. REVIEW (run manually, read-only): existing applicant emails that match
--    the typo rules. Fix them via Admin > Teacher Management > the
--    application modal > Edit email.
-- ---------------------------------------------------------------------------
-- select id, name, email, status, submitted_at
-- from public.teacher_applications
-- where public._sec_email_typo(email)
-- order by submitted_at desc;
--
-- select id, name, email, status, submitted_at
-- from public.admissions
-- where public._sec_email_typo(email)
-- order by submitted_at desc;
--
-- Delivery events once the webhook is live:
-- select lower(email) as email, event, created_at
-- from public.email_delivery_events
-- order by created_at desc limit 50;
