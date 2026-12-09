-- migration_61_security_hardening.sql
--
-- "Fortress" pass: closes the holes found in the security audit
-- (see SECURITY_AUDIT.md). Idempotent - safe to run more than once.
-- Do NOT edit old migrations. Run AFTER migration_60.
--
-- Contents:
--   1. applications bucket: remove anonymous INSERT, add mime/size limits
--   2. public.document_access_log + admin_log_document_access() + view
--   3. public.security_events + rate_limit_events + _sec_rate_ok()
--   4. Application insert guards (admissions + teacher_applications)
--   5. Throttling on every anonymous ref+email RPC
--   6. respond_to_more_info path validation tightened to the app id
--   7. profiles trigger: also block email/id changes + log attempts
--   8. Storage: narrow teacher-uploads / avatars admin clauses for 'marketing'
--   9. Verification queries (commented)

-- ===========================================================================
-- 1. APPLICATIONS BUCKET - uploads only via the Edge Function now
-- ===========================================================================
-- The old policy let ANY anonymous visitor INSERT any file type up to
-- 10 MB at any path. Uploads now go through the upload-application-document
-- Edge Function (magic-byte validation, per-app + per-IP limits, generated
-- paths). Admins keep full access through applications_admin_all
-- (is_admin_scope(['full','people'])) and the CEO recommended-read policy.

drop policy if exists "applications_applicant_upload" on storage.objects;

update storage.buckets
set allowed_mime_types = array[
      'application/pdf',
      'image/jpeg',
      'image/png',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ],
    file_size_limit = 10485760
where id = 'applications';

-- ===========================================================================
-- 2. DOCUMENT ACCESS LOG
--    Who viewed/downloaded which application document, and when.
--    Written only by admin_log_document_access() (security definer); the
--    table itself has no INSERT policy. Only a 'full' admin can read it.
-- ===========================================================================

create table if not exists public.document_access_log (
  id             bigint generated always as identity primary key,
  actor_id       uuid,
  actor_email    text,
  application_id text,
  doc_path       text,
  action         text not null check (action in ('view', 'download')),
  created_at     timestamptz not null default now()
);

alter table public.document_access_log enable row level security;

drop policy if exists "doc_access_log_full_read" on public.document_access_log;
create policy "doc_access_log_full_read" on public.document_access_log
  for select using (public.is_admin_scope(array['full']));

create index if not exists idx_doc_access_log_created on public.document_access_log (created_at desc);
create index if not exists idx_doc_access_log_app on public.document_access_log (application_id);

-- Owner-facing view (security_invoker so it honours the RLS above).
create or replace view public.document_access_log_view
with (security_invoker = true) as
  select id, actor_id, actor_email, application_id, doc_path, action, created_at
  from public.document_access_log;

grant select on public.document_access_log_view to authenticated;

-- Called by the admin document viewer (fire-and-forget). Any admin scope may
-- log - only people/full/ceo can actually reach application documents.
create or replace function public.admin_log_document_access(
  p_path text,
  p_action text,
  p_application_id text default null
)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
begin
  if v_uid is null or not public.is_admin() then
    return;
  end if;
  select p.email into v_email from public.profiles p where p.id = v_uid;
  insert into public.document_access_log (actor_id, actor_email, application_id, doc_path, action)
  values (
    v_uid,
    left(coalesce(v_email, ''), 200),
    left(coalesce(p_application_id, ''), 80),
    left(coalesce(p_path, ''), 500),
    case when p_action = 'download' then 'download' else 'view' end
  );
end;
$$;

revoke all on function public.admin_log_document_access(text, text, text) from public, anon;
grant execute on function public.admin_log_document_access(text, text, text) to authenticated;

-- ===========================================================================
-- 3. SECURITY EVENTS + RATE LIMITING
-- ===========================================================================

create table if not exists public.security_events (
  id         bigint generated always as identity primary key,
  actor_id   uuid,
  actor_role text,
  event      text not null,
  detail     jsonb,
  created_at timestamptz not null default now()
);

alter table public.security_events enable row level security;

drop policy if exists "security_events_full_read" on public.security_events;
create policy "security_events_full_read" on public.security_events
  for select using (public.is_admin_scope(array['full']));

create or replace view public.security_events_view
with (security_invoker = true) as
  select id, actor_id, actor_role, event, detail, created_at
  from public.security_events;

grant select on public.security_events_view to authenticated;

-- Internal logger. Never executable from the API - only security-definer
-- functions and triggers call it.
create or replace function public._sec_log(p_event text, p_detail jsonb default null)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role text;
begin
  if v_uid is not null then
    select p.role into v_role from public.profiles p where p.id = v_uid;
  end if;
  insert into public.security_events (actor_id, actor_role, event, detail)
  values (v_uid, coalesce(v_role, case when v_uid is null then 'anon' else 'unknown' end),
          left(coalesce(p_event, 'unknown'), 80),
          case when p_detail is null then null else p_detail end);
exception when others then
  null; -- logging must never break the guarded operation
end;
$$;

revoke all on function public._sec_log(text, jsonb) from public, anon, authenticated;

-- Fixed-window rate limiter backed by a table (survives across function
-- instances, unlike the in-memory maps in the Edge Functions).
create table if not exists public.rate_limit_events (
  scope      text not null,
  subject    text not null,
  created_at timestamptz not null default now()
);

alter table public.rate_limit_events enable row level security;
-- No policies at all: only security-definer functions touch this table.

create index if not exists idx_rate_limit_events
  on public.rate_limit_events (scope, subject, created_at);
create index if not exists idx_rate_limit_events_created
  on public.rate_limit_events (created_at);

create or replace function public._sec_rate_ok(
  p_scope text,
  p_subject text,
  p_max integer,
  p_window interval
)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_count integer;
begin
  -- Opportunistic prune so the table cannot grow without bound.
  delete from public.rate_limit_events where created_at < now() - interval '1 day';
  delete from public.rate_limit_events
  where scope = p_scope and subject = p_subject
    and created_at < now() - p_window;
  select count(*) into v_count
  from public.rate_limit_events
  where scope = p_scope and subject = p_subject;
  if v_count >= greatest(p_max, 1) then
    return false;
  end if;
  insert into public.rate_limit_events (scope, subject)
  values (left(p_scope, 40), left(p_subject, 200));
  return true;
end;
$$;

revoke all on function public._sec_rate_ok(text, text, integer, interval) from public, anon, authenticated;

-- ===========================================================================
-- 4. APPLICATION INSERT GUARDS
--    admissions + teacher_applications had `with check (true)` - anyone
--    could insert ANY column values, including admin-only fields.
--    These triggers (non-admin callers only; admins/service role bypass)
--    enforce: status pending, sane lengths, email shape, no admin columns,
--    and a per-email insert rate limit.
-- ===========================================================================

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

-- ===========================================================================
-- 5. THROTTLE THE ANONYMOUS ref+email RPCs
--    Every candidate-facing RPC is recreated verbatim from its latest
--    migration (56/57/35/41) plus one _sec_rate_ok() call at the top.
--    On throttle they return the SAME error as a wrong ref+email, so the
--    limit cannot be used as an oracle.
-- ===========================================================================

-- ---- interview_lookup (migration_56) ----
create or replace function public.interview_lookup(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
  if not public._sec_rate_ok('ivf_lookup', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 40, interval '1 hour') then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  select * into v_app from public.teacher_applications a
  where upper(a.id) = upper(trim(p_ref))
    and lower(trim(a.email)) = lower(trim(p_email))
  limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_app.status <> 'interview' then
    return jsonb_build_object('ok', false, 'error', 'not_eligible');
  end if;
  select * into v_a from public.interview_assessments ia
  where ia.application_id = v_app.id;
  if v_a.id is null or v_a.form_opened_at is null then
    return jsonb_build_object('ok', false, 'error', 'not_open');
  end if;
  v_a := public._ivf_finalize_expired(v_a);
  return jsonb_build_object(
    'ok', true,
    'application', public._ivf_app_json(v_app),
    'assessment', public._ivf_candidate_json(v_a)
  );
end;
$$;

-- ---- interview_start (migration_57 version) ----
create or replace function public.interview_start(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
  if not public._sec_rate_ok('ivf_start', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 40, interval '1 hour') then
    return jsonb_build_object('ok', false, 'error', 'not_eligible');
  end if;
  select * into v_app from public._ivf_app(p_ref, p_email);
  if not found or v_app.status <> 'interview' then
    return jsonb_build_object('ok', false, 'error', 'not_eligible');
  end if;
  select * into v_a from public._ivf_assessment(v_app.id);
  if v_a.id is null or v_a.form_opened_at is null then
    return jsonb_build_object('ok', false, 'error', 'not_open');
  end if;
  v_a := public._ivf_finalize_expired(v_a);
  if v_a.status = 'submitted' then
    return jsonb_build_object('ok', true, 'assessment', public._ivf_candidate_json(v_a), 'already', 'submitted');
  end if;
  if v_a.started_at is null
     and v_a.submit_by is not null
     and now() > v_a.submit_by then
    return jsonb_build_object('ok', false, 'error', 'closed');
  end if;
  if v_a.started_at is null then
    update public.interview_assessments
    set started_at = now(),
        deadline_at = least(now() + make_interval(mins => public._ivf_minutes()), v_a.submit_by),
        status = 'in_progress',
        updated_at = now()
    where id = v_a.id
    returning * into v_a;
  end if;
  return jsonb_build_object('ok', true, 'assessment', public._ivf_candidate_json(v_a));
end;
$$;

-- ---- interview_save (migration_57 version; autosave-heavy -> generous cap) ----
create or replace function public.interview_save(p_ref text, p_email text, p_answers jsonb)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
  v_dl  timestamptz;
begin
  if not public._sec_rate_ok('ivf_save', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 400, interval '1 hour') then
    return jsonb_build_object('ok', false, 'error', 'not_eligible');
  end if;
  select * into v_app from public._ivf_app(p_ref, p_email);
  if not found or v_app.status <> 'interview' then
    return jsonb_build_object('ok', false, 'error', 'not_eligible');
  end if;
  select * into v_a from public._ivf_assessment(v_app.id);
  v_a := public._ivf_finalize_expired(v_a);
  if v_a.id is null or v_a.status <> 'in_progress' then
    return jsonb_build_object('ok', false, 'error', 'not_in_progress');
  end if;
  if p_answers is null or jsonb_typeof(p_answers) <> 'object' or length(p_answers::text) > 200000 then
    return jsonb_build_object('ok', false, 'error', 'bad_answers');
  end if;
  v_dl := public._ivf_deadline(v_a);
  if v_dl is not null and now() > v_dl + interval '10 seconds' then
    return jsonb_build_object('ok', false, 'error', 'expired');
  end if;
  update public.interview_assessments
  set answers = answers || p_answers,
      updated_at = now()
  where id = v_a.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---- interview_record_leave (migration_56) ----
create or replace function public.interview_record_leave(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
  if not public._sec_rate_ok('ivf_leave', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 60, interval '1 hour') then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  select * into v_app from public._ivf_app(p_ref, p_email);
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  select * into v_a from public._ivf_assessment(v_app.id);
  v_a := public._ivf_finalize_expired(v_a);
  if v_a.id is null or v_a.status <> 'in_progress' then
    return jsonb_build_object('ok', true, 'leave_count', coalesce(v_a.leave_count, 0), 'submitted', v_a.status = 'submitted');
  end if;
  update public.interview_assessments
  set leave_count = leave_count + 1,
      status = case when leave_count + 1 >= 2 then 'submitted' else status end,
      submit_reason = case when leave_count + 1 >= 2 then 'left_screen' else submit_reason end,
      submitted_at = case when leave_count + 1 >= 2 then now() else submitted_at end,
      updated_at = now()
  where id = v_a.id
  returning * into v_a;
  if v_a.status = 'submitted' and v_a.submit_reason = 'left_screen' then
    perform public._ivf_notify_submitted(v_a);
  end if;
  return jsonb_build_object(
    'ok', true,
    'leave_count', v_a.leave_count,
    'submitted', v_a.status = 'submitted',
    'submit_reason', v_a.submit_reason
  );
end;
$$;

-- ---- interview_submit (migration_56) ----
create or replace function public.interview_submit(p_ref text, p_email text, p_reason text default 'manual', p_answers jsonb default null)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
  v_reason text;
begin
  if not public._sec_rate_ok('ivf_submit', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 60, interval '1 hour') then
    return jsonb_build_object('ok', false, 'error', 'not_eligible');
  end if;
  select * into v_app from public._ivf_app(p_ref, p_email);
  if not found or v_app.status <> 'interview' then
    return jsonb_build_object('ok', false, 'error', 'not_eligible');
  end if;
  select * into v_a from public._ivf_assessment(v_app.id);
  v_a := public._ivf_finalize_expired(v_a);
  if v_a.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_open');
  end if;
  if v_a.status = 'submitted' then
    return jsonb_build_object('ok', true, 'assessment', public._ivf_candidate_json(v_a), 'already', 'submitted');
  end if;
  if v_a.status <> 'in_progress' then
    return jsonb_build_object('ok', false, 'error', 'not_in_progress');
  end if;
  v_reason := case when p_reason = 'time_expired' then 'time_expired' else 'manual' end;
  update public.interview_assessments
  set status = 'submitted',
      submit_reason = v_reason,
      submitted_at = now(),
      answers = case when p_answers is not null and jsonb_typeof(p_answers) = 'object'
                     then answers || p_answers else answers end,
      updated_at = now()
  where id = v_a.id
  returning * into v_a;
  perform public._ivf_notify_submitted(v_a);
  return jsonb_build_object('ok', true, 'assessment', public._ivf_candidate_json(v_a));
end;
$$;

-- ---- interview_record_paste (migration_56) ----
create or replace function public.interview_record_paste(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
  if not public._sec_rate_ok('ivf_paste', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 60, interval '1 hour') then
    return jsonb_build_object('ok', false);
  end if;
  select * into v_app from public._ivf_app(p_ref, p_email);
  if not found then return jsonb_build_object('ok', false); end if;
  select * into v_a from public._ivf_assessment(v_app.id);
  if v_a.id is null then return jsonb_build_object('ok', false); end if;
  update public.interview_assessments
  set paste_attempts = paste_attempts + 1, updated_at = now()
  where id = v_a.id
  returning * into v_a;
  return jsonb_build_object('ok', true, 'paste_attempts', v_a.paste_attempts);
end;
$$;

-- ---- interview_mark_email_sent (migration_56) ----
create or replace function public.interview_mark_email_sent(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
  if not public._sec_rate_ok('ivf_mailsent', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 60, interval '1 hour') then
    return jsonb_build_object('ok', false);
  end if;
  select * into v_app from public._ivf_app(p_ref, p_email);
  if not found then return jsonb_build_object('ok', false); end if;
  select * into v_a from public._ivf_assessment(v_app.id);
  if v_a.id is null then return jsonb_build_object('ok', false); end if;
  v_a := public._ivf_finalize_expired(v_a);
  update public.interview_assessments
  set email_sent = true, updated_at = now()
  where id = v_a.id and submitted_at is not null;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---- track_teacher_application (migration_57 version, plpgsql + throttle) ----
drop function if exists public.track_teacher_application(text, text);
create function public.track_teacher_application(p_ref text, p_email text)
returns table (
  id text,
  name text,
  status application_status,
  submitted_at timestamptz,
  reviewed_at timestamptz,
  interview_at timestamptz,
  interview_details text,
  interview_link text,
  admin_note text,
  ivf_stage text,
  ivf_submit_by timestamptz,
  ivf_form_status text,
  ivf_form_deadline timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public._sec_rate_ok('track', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 40, interval '1 hour') then
    return;
  end if;
  return query
  select a.id, a.name, a.status, a.submitted_at, a.reviewed_at, a.interview_at, a.interview_details, a.interview_link,
         case when a.status = 'more_info' then a.admin_note else null end,
         ia.stage,
         ia.submit_by,
         case
           when ia.id is null then null
           when ia.status = 'submitted' then 'submitted'
           when ia.status = 'in_progress'
                and least(ia.deadline_at, ia.submit_by) is not null
                and now() > least(ia.deadline_at, ia.submit_by) + interval '10 seconds' then 'submitted'
           when ia.status = 'in_progress' then 'in_progress'
           else 'opened'
         end,
         least(ia.deadline_at, ia.submit_by)
  from teacher_applications a
  left join public.interview_assessments ia on ia.application_id = a.id
  where upper(a.id) = upper(trim(p_ref))
    and lower(trim(a.email)) = lower(trim(p_email))
  limit 1;
end;
$$;

grant execute on function public.track_teacher_application(text, text) to anon, authenticated;

-- ---- respond_to_more_info (migration_35 version + path check + throttle) ----
create or replace function public.respond_to_more_info(
  p_ref text,
  p_email text,
  p_documents jsonb
)
returns table (id text, status application_status, documents jsonb, admin_note text)
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_docs jsonb;
  v_new_docs jsonb := '[]'::jsonb;
  v_doc jsonb;
  v_received integer := 0;
begin
  if not public._sec_rate_ok('more_info', lower(coalesce(p_ref,'')) || '|' || lower(coalesce(p_email,'')), 20, interval '1 hour') then
    raise exception 'Too many attempts. Please wait a while and try again.';
  end if;
  select * into v_app
  from public.teacher_applications a
  where upper(a.id) = upper(trim(p_ref))
    and lower(trim(a.email)) = lower(trim(p_email))
  limit 1;

  if not found then
    raise exception 'Application not found for that reference and email.';
  end if;
  if v_app.status is distinct from 'more_info' then
    raise exception 'This application is not waiting for more information (status: %).', v_app.status;
  end if;

  -- Only accept document entries uploaded through the Edge Function for
  -- THIS application: the storage path must live under "<app id>/" (the
  -- function generates <appId>/<docKey>/<random>.<ext>; legacy rows used
  -- teachers/<ref>/...). Anything else is ignored.
  if p_documents is not null and jsonb_typeof(p_documents) = 'array' then
    for v_doc in select * from jsonb_array_elements(p_documents) loop
      if nullif(btrim(coalesce(v_doc ->> 'path', '')), '') is not null
         and (v_doc ->> 'path') like v_app.id || '/%'
         and length(coalesce(v_doc ->> 'path', '')) <= 300
         and length(coalesce(v_doc ->> 'name', '')) <= 200 then
        v_new_docs := v_new_docs || jsonb_build_array(jsonb_build_object(
          'name', coalesce(nullif(btrim(v_doc ->> 'name'), ''), 'Document'),
          'path', v_doc ->> 'path',
          'type', coalesce(v_doc ->> 'type', ''),
          'kind', coalesce(v_doc ->> 'kind', ''),
          'at', now()
        ));
        if jsonb_array_length(v_new_docs) >= 10 then
          exit;
        end if;
      elsif nullif(btrim(coalesce(v_doc ->> 'path', '')), '') is not null
         and (v_doc ->> 'path') like 'teachers/' || v_app.id || '/%' then
        -- Legacy prefix kept for in-flight uploads made before migration_61.
        v_new_docs := v_new_docs || jsonb_build_array(jsonb_build_object(
          'name', coalesce(nullif(btrim(v_doc ->> 'name'), ''), 'Document'),
          'path', v_doc ->> 'path',
          'type', coalesce(v_doc ->> 'type', ''),
          'kind', coalesce(v_doc ->> 'kind', ''),
          'at', now()
        ));
        if jsonb_array_length(v_new_docs) >= 10 then
          exit;
        end if;
      end if;
    end loop;
  end if;
  v_received := jsonb_array_length(v_new_docs);
  if v_received = 0 then
    raise exception 'Please attach at least one document before sending.';
  end if;

  v_docs := coalesce(v_app.documents, '[]'::jsonb) || v_new_docs;

  update public.teacher_applications
  set status = 'pending',
      documents = v_docs,
      info_response_count = info_response_count + 1,
      last_info_response_at = now(),
      replied_seen_at = null,
      admin_note = 'Documents received - back in the review queue.',
      admin_note_history = coalesce(admin_note_history, '[]'::jsonb) || jsonb_build_array(
        jsonb_build_object(
          'at', now(),
          'by', 'applicant',
          'note', 'Applicant uploaded ' || v_received || ' document' || case when v_received = 1 then '' else 's' end || ' in response to the request for more information.'
        )
      ),
      reviewed_at = now()
  where public.teacher_applications.id = v_app.id
  returning * into v_app;

  return query select v_app.id, v_app.status, v_app.documents, v_app.admin_note;
end;
$$;

revoke all on function public.respond_to_more_info(text, text, jsonb) from public;
grant execute on function public.respond_to_more_info(text, text, jsonb) to anon, authenticated;

-- ---- find_recent_admission / find_recent_teacher_application (migration_41,
--      converted to plpgsql so they can be throttled; still boolean-only) ----
drop function if exists public.find_recent_admission(text, text, text, text);
create function public.find_recent_admission(
  p_email      text,
  p_programme  text,
  p_curriculum text,
  p_level      text
)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_found boolean;
begin
  if not public._sec_rate_ok('find_adm', lower(coalesce(p_email,'')), 30, interval '1 hour') then
    return false;
  end if;
  select exists (
    select 1
    from public.admissions a
    where p_email is not null
      and length(btrim(p_email)) > 3
      and lower(btrim(coalesce(a.email, ''))) = lower(btrim(p_email))
      and a.status in ('pending', 'approved')
      and a.submitted_at > now() - interval '30 days'
      and lower(coalesce(a.programme_name, '')) = lower(coalesce(p_programme, ''))
      and lower(coalesce(a.curriculum, '')) = lower(coalesce(p_curriculum, ''))
      and lower(coalesce(a.level, '')) = lower(coalesce(p_level, ''))
  ) into v_found;
  return coalesce(v_found, false);
end;
$$;

revoke all on function public.find_recent_admission(text, text, text, text) from public;
grant execute on function public.find_recent_admission(text, text, text, text) to anon, authenticated;

drop function if exists public.find_recent_teacher_application(text, uuid[]);
create function public.find_recent_teacher_application(
  p_email       text,
  p_course_ids  uuid[]
)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_found boolean;
begin
  if not public._sec_rate_ok('find_job', lower(coalesce(p_email,'')), 30, interval '1 hour') then
    return false;
  end if;
  select exists (
    select 1
    from public.teacher_applications t
    where p_email is not null
      and length(btrim(p_email)) > 3
      and lower(btrim(coalesce(t.email, ''))) = lower(btrim(p_email))
      and t.status in ('pending', 'approved')
      and t.submitted_at > now() - interval '30 days'
      and (
        t.cert_course_id = any(coalesce(p_course_ids, '{}'::uuid[]))
        or t.cert_course_ids && coalesce(p_course_ids, '{}'::uuid[])
      )
  ) into v_found;
  return coalesce(v_found, false);
end;
$$;

revoke all on function public.find_recent_teacher_application(text, uuid[]) from public;
grant execute on function public.find_recent_teacher_application(text, uuid[]) to anon, authenticated;

-- Re-assert the interview RPC grants (CREATE OR REPLACE preserves them, but
-- keep this file self-contained like migration_57 did).
grant execute on function public.interview_lookup(text, text) to anon, authenticated;
grant execute on function public.interview_start(text, text) to anon, authenticated;
grant execute on function public.interview_save(text, text, jsonb) to anon, authenticated;
grant execute on function public.interview_record_leave(text, text) to anon, authenticated;
grant execute on function public.interview_submit(text, text, text, jsonb) to anon, authenticated;
grant execute on function public.interview_record_paste(text, text) to anon, authenticated;
grant execute on function public.interview_mark_email_sent(text, text) to anon, authenticated;

-- ===========================================================================
-- 6. PROFILES TRIGGER - also block email/id changes, and log attempts
--    (role/admin_scope were already guarded by migration_43; email changes
--    could let a user claim another person's admission/portal link).
-- ===========================================================================
create or replace function public.prevent_role_self_escalation()
returns trigger as $$
begin
  if auth.uid() is null then
    return new; -- SQL editor / service role / signup trigger
  end if;
  if tg_op = 'INSERT' then
    if (new.role = 'admin' or new.admin_scope is not null)
       and not public.is_admin_scope(array['full']) then
      perform public._sec_log('admin_create_blocked',
        jsonb_build_object('attempted_role', new.role, 'attempted_scope', new.admin_scope));
      raise exception 'Only a full admin can create an admin account';
    end if;
    return new;
  end if;
  if (new.role is distinct from old.role or new.admin_scope is distinct from old.admin_scope)
     and not public.is_admin_scope(array['full']) then
    perform public._sec_log('role_change_blocked',
      jsonb_build_object('old_role', old.role, 'new_role', new.role,
                         'old_scope', old.admin_scope, 'new_scope', new.admin_scope));
    raise exception 'Only a full admin can change a user''s role or admin scope';
  end if;
  -- Identity columns: only a full admin may re-point a profile at a
  -- different auth user or change the login email.
  if (new.id is distinct from old.id or new.email is distinct from old.email)
     and not public.is_admin_scope(array['full']) then
    perform public._sec_log('identity_change_blocked',
      jsonb_build_object('field', case when new.id is distinct from old.id then 'id' else 'email' end));
    raise exception 'Only a full admin can change a user''s id or email';
  end if;
  return new;
end;
$$ language plpgsql security definer set search_path = public;

drop trigger if exists trg_prevent_role_self_escalation on public.profiles;
create trigger trg_prevent_role_self_escalation
  before insert or update on public.profiles
  for each row execute procedure public.prevent_role_self_escalation();

-- ===========================================================================
-- 7. STORAGE: narrow admin read/delete clauses so 'marketing' (and any
--    future scope) cannot reach course files or profile photos.
--    'people' keeps everything it had; 'full' is implicit in is_admin_scope.
-- ===========================================================================

-- teacher-uploads: was public.is_admin() (every admin scope) -> people only.
drop policy if exists "teacher_uploads_read" on storage.objects;
create policy "teacher_uploads_read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'teacher-uploads'
    and (
      public.is_admin_scope(array['people'])
      or exists (
        select 1 from public.courses c
        where c.id::text = (storage.foldername(objects.name))[2]
          and c.teacher_id = auth.uid()
          and (storage.foldername(objects.name))[1] = auth.uid()::text
      )
      or (
        public.student_portal_unlocked()
        and exists (
          select 1
          from public.courses c
          join public.profiles p on p.id = auth.uid() and p.role = 'student'
          where c.id::text = (storage.foldername(objects.name))[2]
            and c.teacher_id::text = (storage.foldername(objects.name))[1]
            and (
              exists (
                select 1 from public.course_enrollments e
                where e.course_id = c.id and e.student_id = auth.uid()
              )
              or (
                lower(p.learning_type) = 'tuition'
                and public.learning_labels_match(c.curriculum, p.curriculum)
                and public.course_grade_matches(c.grade, p.grade)
              )
            )
        )
      )
    )
  );

drop policy if exists "teacher_uploads_teacher_delete" on storage.objects;
create policy "teacher_uploads_teacher_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'teacher-uploads'
    and (
      public.is_admin_scope(array['people'])
      or exists (
        select 1 from public.courses c
        where c.id::text = (storage.foldername(objects.name))[2]
          and c.teacher_id = auth.uid()
          and (storage.foldername(objects.name))[1] = auth.uid()::text
      )
    )
  );

drop policy if exists "teacher_uploads_submission_read" on storage.objects;
create policy "teacher_uploads_submission_read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'teacher-uploads'
    and (storage.foldername(objects.name))[3] = 'submissions'
    and (
      public.is_admin_scope(array['people'])
      or (storage.foldername(objects.name))[1] = auth.uid()::text
      or exists (
        select 1 from public.courses c
        where c.id::text = (storage.foldername(objects.name))[2]
          and c.teacher_id = auth.uid()
      )
    )
  );

-- avatars: can_see_avatar granted is_admin() -> every scope could view every
-- profile photo. People/operations/ceo keep it; marketing does not need
-- student/teacher photos for the gallery (consented media only).
create or replace function public.can_see_avatar(p_owner uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select auth.uid() is not null and p_owner is not null and (
    p_owner = auth.uid()
    or public.is_admin_scope(array['people','operations','ceo'])
    or public.message_can_reach(auth.uid(), p_owner)
    or public.message_can_reach(p_owner, auth.uid())
    or exists (
      select 1 from public.parent_students ps
      where (ps.parent_id = auth.uid() and ps.student_id = p_owner)
         or (ps.student_id = auth.uid() and ps.parent_id = p_owner)
    )
  );
$$;

revoke all on function public.can_see_avatar(uuid) from public;
grant execute on function public.can_see_avatar(uuid) to authenticated;

-- ===========================================================================
-- 8. RETENTION REVIEW (Kenya Data Protection Act - flag only, never deletes)
--    Lists application documents belonging to REJECTED applications older
--    than the retention window so the owner can decide case-by-case.
--    Nothing is deleted automatically. Adjust the interval below if the
--    school's retention policy changes (e.g. interval '180 days').
-- ===========================================================================
create or replace view public.rejected_applicant_docs_review
with (security_invoker = true) as
select 'teacher'::text as kind, t.id as application_id, t.name, t.email,
       t.status::text as status, t.reviewed_at, t.submitted_at,
       jsonb_array_length(coalesce(t.documents, '[]'::jsonb)) as doc_count,
       (select string_agg(d ->> 'path', ', ')
          from jsonb_array_elements(coalesce(t.documents, '[]'::jsonb)) d
         where nullif(d ->> 'path', '') is not null) as doc_paths
from public.teacher_applications t
where t.status = 'rejected'
  and coalesce(t.reviewed_at, t.submitted_at) < now() - interval '90 days'
union all
select 'student'::text, a.id, a.name, a.email,
       a.status::text, a.reviewed_at, a.submitted_at,
       0, null
from public.admissions a
where a.status = 'rejected'
  and coalesce(a.reviewed_at, a.submitted_at) < now() - interval '90 days';

grant select on public.rejected_applicant_docs_review to authenticated;

-- ===========================================================================
-- 9. VERIFICATION QUERIES (run in the SQL editor; commented on purpose)
-- ===========================================================================
--
-- (a) No table in public lacks RLS:
--   select relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
--   where n.nspname='public' and c.relkind='r'
--     and not c.relrowsecurity order by 1;
--   -- expect: 0 rows
--
-- (b) Permissive anon policies left:
--   select tablename, policyname, qual, with_check from pg_policies
--   where schemaname='public' and ('anon' = any(roles) or roles='{public}')
--   order by 1,2;
--   -- expect only: programmes_public_read, cert_courses_public_read,
--   -- admissions_insert (now guarded by trigger), teacher_apps_insert
--   -- (guarded), gallery_items_public_read
--
-- (c) Anonymous application-document upload now fails:
--   -- as anon: insert into storage.objects(bucket_id,name) values
--   --   ('applications','probe/x.pdf');  -- expect RLS error
--
-- (d) Rate limiter works:
--   select * from public.rate_limit_events order by created_at desc limit 20;
--
-- (e) Document access log (owner only):
--   select * from public.document_access_log_view order by created_at desc limit 50;
--
-- (f) Security events (owner only):
--   select * from public.security_events_view order by created_at desc limit 50;
--
-- (g) EXISTING application documents whose extension is not an allowed
--    upload type (review list - nothing is moved or deleted):
--   select name,
--          lower(split_part(name, '.', -1)) as ext
--   from storage.objects
--   where bucket_id = 'applications'
--     and lower(split_part(name, '.', -1)) not in ('pdf','jpg','jpeg','png','docx')
--   order by name;
--   -- .doc/.docm/.xlsm/.exe/.html etc. show up here for manual review.
--
-- (h) Bucket settings:
--   select id, public, file_size_limit, allowed_mime_types
--   from storage.buckets where id = 'applications';
