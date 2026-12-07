-- migration_56_interview_form.sql
--
-- Written teacher-interview assessment ("Teacher Interview Form").
--
--   interview_assessments - one row per teacher application that has been
--     invited to the written form. The school opens the form per candidate
--     (form_opened_at); the candidate then starts a single timed attempt
--     (started_at / deadline_at = started_at + 30 minutes, matching
--     INTERVIEW_FORM_MINUTES in js/interview-questions.js - the database is
--     the authority, the browser countdown is display only).
--
--   Candidate access is ONLY through security-definer RPCs that verify the
--     application reference + the email used to apply, that the application
--     is at status 'interview', and that an admin opened the form. anon gets
--     NO direct table access (RLS enabled, no anon policies).
--
--   Admin access: 'people', 'ceo' or 'full' scopes can read the table and
--     call the admin RPCs (open form / save marks / mark emails sent).
--
--   On every submission (manual, time_expired or left_screen) a bell
--     notification is written for every people/ceo/full admin, deep-linking
--     to admin/interview-answers.html?focus=<ref> (same pattern as
--     migrations 48/52/55).
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run BEFORE deploying the code that uses it.

-- ---------------------------------------------------------------------------
-- 1. Table
-- ---------------------------------------------------------------------------
create table if not exists public.interview_assessments (
  id                  uuid primary key default gen_random_uuid(),
  application_id      text not null unique
                      references public.teacher_applications (id) on delete cascade,
  form_opened_at      timestamptz,
  form_opened_by      uuid references public.profiles (id) on delete set null,
  started_at          timestamptz,
  deadline_at         timestamptz,
  submitted_at        timestamptz,
  status              text not null default 'opened'
                      check (status in ('opened', 'in_progress', 'submitted')),
  submit_reason       text check (submit_reason in ('manual', 'time_expired', 'left_screen')),
  leave_count         integer not null default 0,
  paste_attempts      integer not null default 0,
  answers             jsonb not null default '{}'::jsonb,
  -- Staff Interview Guide scorecard (max in parentheses)
  score_qualifications integer check (score_qualifications is null or score_qualifications between 0 and 15),
  score_role_knowledge integer check (score_role_knowledge is null or score_role_knowledge between 0 and 20),
  score_communication  integer check (score_communication is null or score_communication between 0 and 15),
  score_problem_solving integer check (score_problem_solving is null or score_problem_solving between 0 and 10),
  score_digital         integer check (score_digital is null or score_digital between 0 and 10),
  score_safeguarding    integer check (score_safeguarding is null or score_safeguarding between 0 and 15),
  score_teamwork        integer check (score_teamwork is null or score_teamwork between 0 and 10),
  score_practical       integer check (score_practical is null or score_practical between 0 and 5),
  total_score          integer generated always as (
                        coalesce(score_qualifications,0) + coalesce(score_role_knowledge,0)
                        + coalesce(score_communication,0) + coalesce(score_problem_solving,0)
                        + coalesce(score_digital,0) + coalesce(score_safeguarding,0)
                        + coalesce(score_teamwork,0) + coalesce(score_practical,0)
                      ) stored,
  marking_notes        text,
  safeguarding_concern boolean not null default false,
  safeguarding_note    text,
  marked_by            uuid references public.profiles (id) on delete set null,
  marked_at            timestamptz,
  email_sent           boolean not null default false,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create index if not exists idx_interview_assessments_app on public.interview_assessments (application_id);
create index if not exists idx_interview_assessments_status on public.interview_assessments (status, submitted_at desc);

alter table public.interview_assessments enable row level security;

-- Admin read for the marking page. No anon/authenticated-user policies at
-- all: candidates only ever reach data through the RPCs below.
drop policy if exists "interview_assess_admin_select" on public.interview_assessments;
create policy "interview_assess_admin_select" on public.interview_assessments
  for select using (public.is_admin_scope(array['people','ceo']));

-- ---------------------------------------------------------------------------
-- 2. Private helpers (not executable by anon - see the revokes at the end)
-- ---------------------------------------------------------------------------

-- The application row for a ref+email pair, or nothing.
create or replace function public._ivf_app(p_ref text, p_email text)
returns public.teacher_applications
language sql stable security definer set search_path = public
as $$
  select a.* from public.teacher_applications a
  where upper(a.id) = upper(trim(p_ref))
    and lower(trim(a.email)) = lower(trim(p_email))
  limit 1;
$$;

-- The assessment row for an application id, or nothing.
create or replace function public._ivf_assessment(p_application_id text)
returns public.interview_assessments
language sql stable security definer set search_path = public
as $$
  select ia.* from public.interview_assessments ia
  where ia.application_id = p_application_id
  limit 1;
$$;

-- Levels summary for the candidate's read-only details card: resolves the
-- teaching_levels jsonb ({cert_course_id: [levels]}) to course names.
create or replace function public._ivf_levels_summary(p_app public.teacher_applications)
returns text
language sql stable security definer set search_path = public
as $$
  select string_agg(cc.name || ': ' || g.lv_list, ' | ' order by cc.name)
  from (
    select e.k as course_key, string_agg(distinct lv, ', ' order by lv) as lv_list
    from jsonb_each(coalesce(p_app.teaching_levels, '{}'::jsonb)) e(k, v)
    cross join lateral (
      select x.lv from (
        select jsonb_array_elements_text(e.v) as lv where jsonb_typeof(e.v) = 'array'
        union all
        select e.v #>> '{}' where jsonb_typeof(e.v) <> 'array'
      ) x where btrim(x.lv) <> ''
    ) s(lv)
    group by e.k
  ) g
  join public.cert_courses cc on cc.id::text = g.course_key;
$$;

-- Bell notification for every people/ceo/full admin. Called only on the
-- transition INTO 'submitted', so it fires exactly once per attempt.
create or replace function public._ivf_notify_submitted(p_assessment public.interview_assessments)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_name text;
  v_reason text;
begin
  select a.name into v_name from public.teacher_applications a where a.id = p_assessment.application_id;
  v_reason := case p_assessment.submit_reason
    when 'time_expired' then 'time ran out'
    when 'left_screen'  then 'the candidate left the exam screen twice'
    else 'submitted by the candidate'
  end;
  insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
  select
    p.id,
    'interview_assessment',
    'Interview form submitted: ' || coalesce(v_name, p_assessment.application_id),
    'The written interview for ' || p_assessment.application_id || ' was submitted (' || v_reason || ').',
    'interview-answers.html?focus=' || p_assessment.application_id,
    'ivassess_' || p_assessment.id::text || '_' || p.id::text
  from public.profiles p
  where p.role = 'admin'
    and coalesce(p.admin_scope, 'full') in ('people', 'ceo', 'full')
  on conflict (user_id, dedupe_key) do nothing;
end;
$$;

-- Past-deadline sweeper: an attempt still 'in_progress' after deadline + the
-- ~10s save grace is treated as submitted (reason 'time_expired') - this is
-- what covers a candidate who closed the browser without submitting.
create or replace function public._ivf_finalize_expired(p_a public.interview_assessments)
returns public.interview_assessments
language plpgsql security definer set search_path = public
as $$
begin
  if p_a.id is not null
     and p_a.status = 'in_progress'
     and p_a.deadline_at is not null
     and now() > p_a.deadline_at + interval '10 seconds' then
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

-- Candidate-safe view of an assessment (never the marking fields).
create or replace function public._ivf_candidate_json(p_assessment public.interview_assessments)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
    'id', p_assessment.id,
    'status', p_assessment.status,
    'started_at', p_assessment.started_at,
    'deadline_at', p_assessment.deadline_at,
    'submitted_at', p_assessment.submitted_at,
    'submit_reason', p_assessment.submit_reason,
    'leave_count', p_assessment.leave_count,
    'paste_attempts', p_assessment.paste_attempts,
    'email_sent', p_assessment.email_sent,
    'answers', p_assessment.answers
  );
$$;

-- Candidate-safe view of the application details card.
create or replace function public._ivf_app_json(p_app public.teacher_applications)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
    'id', p_app.id,
    'name', p_app.name,
    'tsc_number', p_app.tsc_number,
    'position', p_app.employment_type,
    'subjects', p_app.cert_course_name,
    'levels_summary', public._ivf_levels_summary(p_app)
  );
$$;

-- ---------------------------------------------------------------------------
-- 3. Candidate RPCs (anon + authenticated)
-- ---------------------------------------------------------------------------

-- Verify ref + email and return everything the form page needs:
-- the read-only application details and the current attempt state.
create or replace function public.interview_lookup(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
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

-- Start the single attempt. Idempotent: an existing started_at is returned
-- unchanged, so refreshing or reopening NEVER resets the timer.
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
  if v_a.started_at is null then
    update public.interview_assessments
    set started_at = now(),
        -- 30 minutes: INTERVIEW_FORM_MINUTES in js/interview-questions.js
        deadline_at = now() + interval '30 minutes',
        status = 'in_progress',
        updated_at = now()
    where id = v_a.id
    returning * into v_a;
  end if;
  return jsonb_build_object('ok', true, 'assessment', public._ivf_candidate_json(v_a));
end;
$$;

-- Autosave answers. Rejected once the deadline + ~10s grace has passed.
create or replace function public.interview_save(p_ref text, p_email text, p_answers jsonb)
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
  v_a := public._ivf_finalize_expired(v_a);
  if v_a.id is null or v_a.status <> 'in_progress' then
    return jsonb_build_object('ok', false, 'error', 'not_in_progress');
  end if;
  if p_answers is null or jsonb_typeof(p_answers) <> 'object' or length(p_answers::text) > 200000 then
    return jsonb_build_object('ok', false, 'error', 'bad_answers');
  end if;
  if now() > v_a.deadline_at + interval '10 seconds' then
    return jsonb_build_object('ok', false, 'error', 'expired');
  end if;
  update public.interview_assessments
  set answers = answers || p_answers,
      updated_at = now()
  where id = v_a.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Leaving-the-screen counter. Stored server-side so refresh/close cannot
-- reset it. Second leave submits the attempt (reason 'left_screen') and
-- notifies the admins.
create or replace function public.interview_record_leave(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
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

-- Submit the attempt (manual from the review screen, or time_expired from
-- the auto-submit). Idempotent: an already-submitted attempt is returned
-- unchanged and does NOT notify twice.
create or replace function public.interview_submit(p_ref text, p_email text, p_reason text default 'manual', p_answers jsonb default null)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
  v_reason text;
begin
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

-- Paste-attempt counter (the >30-char paste heuristic on the client).
create or replace function public.interview_record_paste(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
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

-- The candidate browser calls this AFTER the submission emails went out, so
-- admins know whether the leave-screen path still owes them an email.
create or replace function public.interview_mark_email_sent(p_ref text, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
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

-- ---------------------------------------------------------------------------
-- 4. Admin RPCs (authenticated; scope checked inside)
-- ---------------------------------------------------------------------------

-- "Open form and copy link" on admin/interviews.html. Creates the attempt
-- row (or returns the existing one) with form_opened_at stamped once.
create or replace function public.admin_open_interview_form(p_application_id text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
begin
  if not public.is_admin_scope(array['people','ceo']) then
    raise exception 'You do not have permission to open interview forms.';
  end if;
  select * into v_app from public.teacher_applications where id = p_application_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_app.status <> 'interview' then
    return jsonb_build_object('ok', false, 'error', 'not_eligible',
      'message', 'Only applicants at the interview stage can use the written form.');
  end if;
  insert into public.interview_assessments (application_id, form_opened_at, form_opened_by)
  values (v_app.id, now(), auth.uid())
  on conflict (application_id) do nothing;
  select * into v_a from public.interview_assessments where application_id = v_app.id;
  return jsonb_build_object('ok', true, 'assessment', jsonb_build_object(
    'id', v_a.id, 'form_opened_at', v_a.form_opened_at, 'status', v_a.status));
end;
$$;

-- Save the Staff Interview Guide marks + notes. Scores are validated
-- 0..max per criterion; total_score is the generated column.
create or replace function public.admin_save_interview_marks(
  p_assessment_id uuid,
  p_scores jsonb,
  p_notes text default null,
  p_safeguarding boolean default false,
  p_safeguarding_note text default null
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_a public.interview_assessments%rowtype;
  v_scores jsonb := coalesce(p_scores, '{}'::jsonb);
  k text;
  v_val text;
  v_num integer;
begin
  if not public.is_admin_scope(array['people','ceo']) then
    raise exception 'You do not have permission to mark interview answers.';
  end if;
  select * into v_a from public.interview_assessments where id = p_assessment_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  -- Validate every provided score: integer within its criterion maximum.
  for k, v_val in select * from jsonb_each_text(v_scores) loop
    if k not in ('score_qualifications','score_role_knowledge','score_communication',
                 'score_problem_solving','score_digital','score_safeguarding',
                 'score_teamwork','score_practical') then
      return jsonb_build_object('ok', false, 'error', 'bad_score_key');
    end if;
    if v_val is null or v_val = '' then continue; end if;
    if v_val !~ '^-?\d+$' then
      return jsonb_build_object('ok', false, 'error', 'bad_score');
    end if;
    v_num := v_val::integer;
    if (k = 'score_qualifications' and (v_num < 0 or v_num > 15))
    or (k = 'score_role_knowledge' and (v_num < 0 or v_num > 20))
    or (k = 'score_communication'  and (v_num < 0 or v_num > 15))
    or (k = 'score_problem_solving' and (v_num < 0 or v_num > 10))
    or (k = 'score_digital'         and (v_num < 0 or v_num > 10))
    or (k = 'score_safeguarding'    and (v_num < 0 or v_num > 15))
    or (k = 'score_teamwork'        and (v_num < 0 or v_num > 10))
    or (k = 'score_practical'       and (v_num < 0 or v_num > 5)) then
      return jsonb_build_object('ok', false, 'error', 'score_out_of_range');
    end if;
  end loop;
  update public.interview_assessments set
    score_qualifications = case when v_scores ? 'score_qualifications' then nullif(v_scores->>'score_qualifications','')::integer else score_qualifications end,
    score_role_knowledge = case when v_scores ? 'score_role_knowledge' then nullif(v_scores->>'score_role_knowledge','')::integer else score_role_knowledge end,
    score_communication  = case when v_scores ? 'score_communication'  then nullif(v_scores->>'score_communication','')::integer  else score_communication end,
    score_problem_solving= case when v_scores ? 'score_problem_solving' then nullif(v_scores->>'score_problem_solving','')::integer else score_problem_solving end,
    score_digital        = case when v_scores ? 'score_digital'        then nullif(v_scores->>'score_digital','')::integer        else score_digital end,
    score_safeguarding   = case when v_scores ? 'score_safeguarding'   then nullif(v_scores->>'score_safeguarding','')::integer   else score_safeguarding end,
    score_teamwork       = case when v_scores ? 'score_teamwork'       then nullif(v_scores->>'score_teamwork','')::integer       else score_teamwork end,
    score_practical      = case when v_scores ? 'score_practical'      then nullif(v_scores->>'score_practical','')::integer      else score_practical end,
    marking_notes = p_notes,
    safeguarding_concern = coalesce(p_safeguarding, false),
    safeguarding_note = p_safeguarding_note,
    marked_by = auth.uid(),
    marked_at = now(),
    updated_at = now()
  where id = p_assessment_id
  returning * into v_a;
  return jsonb_build_object('ok', true, 'total_score', v_a.total_score);
end;
$$;

-- Admin side of the pending-email sweep: the admin portal sends the
-- submission emails itself when the candidate's browser could not (the
-- leave-screen path may freeze the page), then stamps this.
create or replace function public.admin_mark_interview_emails_sent(p_assessment_id uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_admin_scope(array['people','ceo']) then
    raise exception 'You do not have permission to update interview assessments.';
  end if;
  update public.interview_assessments
  set email_sent = true, updated_at = now()
  where id = p_assessment_id and submitted_at is not null;
  return jsonb_build_object('ok', true);
end;
$$;

-- Flips every in-progress attempt past its deadline to submitted
-- (time_expired) and notifies the admins - the admin page calls this on
-- load so closed-browser expiries are recorded even if the candidate never
-- returns.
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
      and deadline_at is not null
      and now() > deadline_at + interval '10 seconds'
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
-- 5. Grants
-- ---------------------------------------------------------------------------
-- Candidate RPCs: callable by anonymous applicants (they prove identity with
-- ref + email inside the function).
grant execute on function public.interview_lookup(text, text) to anon, authenticated;
grant execute on function public.interview_start(text, text) to anon, authenticated;
grant execute on function public.interview_save(text, text, jsonb) to anon, authenticated;
grant execute on function public.interview_record_leave(text, text) to anon, authenticated;
grant execute on function public.interview_record_paste(text, text) to anon, authenticated;
grant execute on function public.interview_submit(text, text, text, jsonb) to anon, authenticated;
grant execute on function public.interview_mark_email_sent(text, text) to anon, authenticated;

-- Admin RPCs: signed-in admins only (scope enforced inside each function).
grant execute on function public.admin_open_interview_form(text) to authenticated;
grant execute on function public.admin_save_interview_marks(uuid, jsonb, text, boolean, text) to authenticated;
grant execute on function public.admin_mark_interview_emails_sent(uuid) to authenticated;
grant execute on function public.admin_finalize_expired_interviews() to authenticated;

-- Private helpers: nobody but the definer-owner may call them directly.
revoke all on function public._ivf_app(text, text) from public, anon, authenticated;
revoke all on function public._ivf_assessment(text) from public, anon, authenticated;
revoke all on function public._ivf_levels_summary(public.teacher_applications) from public, anon, authenticated;
revoke all on function public._ivf_notify_submitted(public.interview_assessments) from public, anon, authenticated;
revoke all on function public._ivf_candidate_json(public.interview_assessments) from public, anon, authenticated;
revoke all on function public._ivf_app_json(public.teacher_applications) from public, anon, authenticated;
revoke all on function public._ivf_finalize_expired(public.interview_assessments) from public, anon, authenticated;
