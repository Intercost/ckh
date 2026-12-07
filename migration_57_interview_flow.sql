-- migration_57_interview_flow.sql
--
-- Two-stage teacher interview flow, on top of migration_56.
--
--   Stage 1 - written form: an admin sends the candidate the written interview
--     (admin_send_interview_form). The attempt must be submitted by submit_by;
--     the exam timer is still INTERVIEW_FORM_MINUTES (30) from Start, capped
--     by submit_by. An attempt still running at submit_by is auto-submitted
--     (time_expired). Rows with submit_by NULL (e.g. the JOB-DEMO*
--     candidates) keep working with no submit-by deadline.
--
--   Stage 2 - one-on-one: once the written attempt is submitted, an admin
--     schedules the live interview (admin_schedule_one_on_one), which sets
--     interview_at / interview_link / interview_details on the application
--     and stage = 'one_on_one' on the assessment.
--
--   invite_email_sent_at stamps when Email 1 (the written-form invitation)
--     actually went out - the browser sends it after the RPC succeeds, then
--     calls admin_mark_invite_email_sent.
--
--   track_teacher_application is dropped and recreated (its return type
--     grows) to expose stage / submit_by / form status - never marks or
--     answers.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_56 and BEFORE deploying the code that uses it.

-- ---------------------------------------------------------------------------
-- 1. New columns on interview_assessments
-- ---------------------------------------------------------------------------
alter table public.interview_assessments
  add column if not exists submit_by timestamptz;

alter table public.interview_assessments
  add column if not exists stage text not null default 'written_form';

alter table public.interview_assessments
  add column if not exists invite_email_sent_at timestamptz;

alter table public.interview_assessments
  drop constraint if exists interview_assessments_stage_check;
alter table public.interview_assessments
  add constraint interview_assessments_stage_check
  check (stage in ('written_form', 'one_on_one'));

-- ---------------------------------------------------------------------------
-- 2. Helpers
-- ---------------------------------------------------------------------------

-- The exam length in minutes. MUST match INTERVIEW_FORM_MINUTES in
-- js/interview-questions.js - the database is the authority.
create or replace function public._ivf_minutes()
returns integer
language sql immutable set search_path = public
as $$ select 30; $$;

-- The effective deadline of an attempt: the exam timer, capped by submit_by.
-- least() ignores NULLs in Postgres, so a NULL submit_by means "no cap"
-- (the JOB-DEMO* rows) and a NULL deadline_at means "not started".
create or replace function public._ivf_deadline(p_a public.interview_assessments)
returns timestamptz
language sql stable set search_path = public
as $$ select least(p_a.deadline_at, p_a.submit_by); $$;

revoke all on function public._ivf_minutes() from public, anon, authenticated;
revoke all on function public._ivf_deadline(public.interview_assessments) from public, anon, authenticated;

-- Past-effective-deadline sweeper: an attempt still 'in_progress' after
-- least(deadline_at, submit_by) + the ~10s save grace is submitted
-- (time_expired) - covers a candidate who closed the browser.
create or replace function public._ivf_finalize_expired(p_a public.interview_assessments)
returns public.interview_assessments
language plpgsql security definer set search_path = public
as $$
declare
  v_dl timestamptz;
begin
  v_dl := public._ivf_deadline(p_a);
  if p_a.id is not null
     and p_a.status = 'in_progress'
     and v_dl is not null
     and now() > v_dl + interval '10 seconds' then
    update public.interview_assessments
    set status = 'submitted',
        submit_reason = 'time_expired',
        submitted_at = now(),
        updated_at = now()
    where id = p_a.id
    returning * into p_a;
    perform public._ivf_notify_submitted(p_a);
  end if;
  return p_a;
end;
$$;

-- Candidate-safe view gains submit_by + stage (never marks or answers).
create or replace function public._ivf_candidate_json(p_assessment public.interview_assessments)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
    'id', p_assessment.id,
    'status', p_assessment.status,
    'stage', p_assessment.stage,
    'started_at', p_assessment.started_at,
    'deadline_at', p_assessment.deadline_at,
    'submit_by', p_assessment.submit_by,
    'submitted_at', p_assessment.submitted_at,
    'submit_reason', p_assessment.submit_reason,
    'leave_count', p_assessment.leave_count,
    'paste_attempts', p_assessment.paste_attempts,
    'email_sent', p_assessment.email_sent,
    'answers', p_assessment.answers
  );
$$;

-- ---------------------------------------------------------------------------
-- 3. Candidate RPCs - recreate the ones whose deadline rules changed
-- ---------------------------------------------------------------------------

-- Start the single attempt. Idempotent: an existing started_at is returned
-- unchanged. Blocked once submit_by has passed; the deadline is the exam
-- length capped by submit_by.
create or replace function public.interview_start(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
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
  -- The submit-by cutoff applies to attempts that have not started yet; a
  -- running attempt was already finalised above if it is past it.
  if v_a.started_at is null
     and v_a.submit_by is not null
     and now() > v_a.submit_by then
    return jsonb_build_object('ok', false, 'error', 'closed');
  end if;
  if v_a.started_at is null then
    update public.interview_assessments
    set started_at = now(),
        -- _ivf_minutes() = INTERVIEW_FORM_MINUTES in js/interview-questions.js;
        -- least() caps the timer at submit_by (NULL submit_by = no cap).
        deadline_at = least(now() + make_interval(mins => public._ivf_minutes()), v_a.submit_by),
        status = 'in_progress',
        updated_at = now()
    where id = v_a.id
    returning * into v_a;
  end if;
  return jsonb_build_object('ok', true, 'assessment', public._ivf_candidate_json(v_a));
end;
$$;

-- Autosave: rejected once least(deadline_at, submit_by) + ~10s grace passed.
create or replace function public.interview_save(p_ref text, p_email text, p_answers jsonb)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
  v_dl  timestamptz;
begin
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

-- Admin sweep: honour submit_by as well as deadline_at.
create or replace function public.admin_finalize_expired_interviews()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_a public.interview_assessments%rowtype;
  v_n integer := 0;
begin
  if not public.is_admin_scope(array['people','ceo']) then
    raise exception 'You do not have permission to update interview assessments.';
  end if;
  for v_a in
    select * from public.interview_assessments
    where status = 'in_progress'
      and public._ivf_deadline(interview_assessments.*) is not null
      and now() > public._ivf_deadline(interview_assessments.*) + interval '10 seconds'
  loop
    update public.interview_assessments
    set status = 'submitted',
        submit_reason = 'time_expired',
        submitted_at = now(),
        updated_at = now()
    where id = v_a.id
    returning * into v_a;
    perform public._ivf_notify_submitted(v_a);
    v_n := v_n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'finalized', v_n);
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Admin RPCs for the two-stage flow
-- ---------------------------------------------------------------------------

-- "Open form and send link" / "Resend / extend deadline". Sets the
-- application to the interview stage, opens the written form, stores the
-- submit-by cutoff and re-opens the stage. Returns what the email needs.
-- The 'ceo' scope may only act on applications recommended to the CEO
-- (same rule as migration_53).
create or replace function public.admin_send_interview_form(
  p_application_id text,
  p_submit_by       timestamptz,
  p_note            text default null,
  p_ceo_note        text default null
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
  if not public.is_admin_scope(array['people','ceo','full']) then
    raise exception 'You do not have permission to send interview forms.';
  end if;
  if p_submit_by is null or p_submit_by <= now() then
    return jsonb_build_object('ok', false, 'error', 'bad_submit_by',
      'message', 'Choose a submit-by date and time in the future.');
  end if;
  select * into v_app from public.teacher_applications where id = p_application_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  -- CEO scope: only applicants recommended to the CEO (migration_53 rule).
  if public.admin_scope() = 'ceo'
     and not exists (
       select 1 from public.teacher_application_recommendations r
       where r.application_id = v_app.id
     ) then
    return jsonb_build_object('ok', false, 'error', 'not_recommended',
      'message', 'This application was not recommended to the CEO.');
  end if;

  update public.teacher_applications
  set status = 'interview', reviewed_at = now()
  where id = v_app.id;

  insert into public.interview_assessments
    (application_id, form_opened_at, form_opened_by, submit_by, stage, invite_email_sent_at)
  values
    (v_app.id, now(), auth.uid(), p_submit_by, 'written_form', null)
  on conflict (application_id) do update set
    form_opened_at       = coalesce(interview_assessments.form_opened_at, now()),
    submit_by            = excluded.submit_by,
    stage                = 'written_form',
    invite_email_sent_at = null,   -- a new email is about to go out
    updated_at           = now();

  select * into v_a from public.interview_assessments where application_id = v_app.id;

  -- An attempt already running gets its deadline recomputed against the new
  -- submit-by (extension gives it more room, an earlier cutoff shortens it).
  if v_a.status = 'in_progress' and v_a.started_at is not null then
    update public.interview_assessments
    set deadline_at = least(v_a.started_at + make_interval(mins => public._ivf_minutes()), v_a.submit_by),
        updated_at = now()
    where id = v_a.id
    returning * into v_a;
  end if;

  -- CEO path: record the decision on the recommendation row too, exactly
  -- like ceo_schedule_interview did for the old flow.
  if public.admin_scope() = 'ceo' then
    update public.teacher_application_recommendations
    set ceo_status = 'interview',
        ceo_note = coalesce(nullif(btrim(coalesce(p_ceo_note, '')), ''), ceo_note),
        decided_by = auth.uid(),
        decided_at = now()
    where application_id = v_app.id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'application', jsonb_build_object(
      'id', v_app.id, 'name', v_app.name, 'email', v_app.email),
    'assessment', jsonb_build_object(
      'id', v_a.id, 'submit_by', v_a.submit_by, 'status', v_a.status,
      'invite_email_sent_at', v_a.invite_email_sent_at)
  );
end;
$$;

-- The browser stamps this after Email 1 actually went out (mirrors
-- interview_mark_email_sent for the submission notice).
create or replace function public.admin_mark_invite_email_sent(p_application_id text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_admin_scope(array['people','ceo','full']) then
    raise exception 'You do not have permission to update interview assessments.';
  end if;
  update public.interview_assessments
  set invite_email_sent_at = now(), updated_at = now()
  where application_id = p_application_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Stage 2: schedule the one-on-one interview for a submitted written form.
-- Sets interview_at / interview_link / interview_details on the application
-- (so it lands on Scheduled Interviews) and stage = 'one_on_one'.
create or replace function public.admin_schedule_one_on_one(
  p_application_id text,
  p_interview_at    timestamptz,
  p_meeting_link    text default null,
  p_details         text default null
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
  v_link text;
  v_details text;
begin
  if not public.is_admin_scope(array['people','ceo','full']) then
    raise exception 'You do not have permission to schedule interviews.';
  end if;
  if p_interview_at is null then
    return jsonb_build_object('ok', false, 'error', 'bad_time',
      'message', 'Choose an interview date and time.');
  end if;
  select * into v_app from public.teacher_applications where id = p_application_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if public.admin_scope() = 'ceo'
     and not exists (
       select 1 from public.teacher_application_recommendations r
       where r.application_id = v_app.id
     ) then
    return jsonb_build_object('ok', false, 'error', 'not_recommended',
      'message', 'This application was not recommended to the CEO.');
  end if;

  select * into v_a from public.interview_assessments where application_id = v_app.id;
  if v_a.id is not null then
    v_a := public._ivf_finalize_expired(v_a);
  end if;
  if v_a.id is null or v_a.status <> 'submitted' then
    return jsonb_build_object('ok', false, 'error', 'not_submitted',
      'message', 'The written interview must be submitted before the one-on-one can be scheduled.');
  end if;

  v_link := nullif(btrim(coalesce(p_meeting_link, '')), '');
  v_details := btrim(coalesce(p_details, ''));

  update public.teacher_applications
  set status = 'interview',
      interview_at = p_interview_at,
      interview_link = v_link,
      interview_details = v_details,
      reviewed_at = now()
  where id = v_app.id
  returning * into v_app;

  update public.interview_assessments
  set stage = 'one_on_one', updated_at = now()
  where id = v_a.id;

  return jsonb_build_object(
    'ok', true,
    'application', jsonb_build_object(
      'id', v_app.id, 'name', v_app.name, 'email', v_app.email,
      'interview_at', v_app.interview_at,
      'interview_link', v_app.interview_link,
      'interview_details', v_app.interview_details)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. track_teacher_application - drop + recreate with the flow columns
--    (return type changed; same pattern as migration_31). Never returns
--    marks or answers.
-- ---------------------------------------------------------------------------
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
language sql
security definer
set search_path = public
as $$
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
$$;

grant execute on function public.track_teacher_application(text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Grants for the new admin RPCs
-- ---------------------------------------------------------------------------
grant execute on function public.admin_send_interview_form(text, timestamptz, text, text) to authenticated;
grant execute on function public.admin_mark_invite_email_sent(text) to authenticated;
grant execute on function public.admin_schedule_one_on_one(text, timestamptz, text, text) to authenticated;

-- Candidate RPCs keep their migration_56 grants (CREATE OR REPLACE preserves
-- them); re-grant anyway so this file is self-contained.
grant execute on function public.interview_start(text, text) to anon, authenticated;
grant execute on function public.interview_save(text, text, jsonb) to anon, authenticated;
