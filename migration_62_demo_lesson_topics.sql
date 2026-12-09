-- migration_62_demo_lesson_topics.sql
--
-- Demo-lesson topics for the written-interview invite (Email 1).
-- Idempotent - safe to run more than once. Run AFTER migration_61.
--
-- Contents:
--   1. public.demo_lesson_topics (subject, topic) + seed rows
--      - SELECT: admin scopes that may send interview forms
--        (full / people / ceo - same list as admin_send_interview_form)
--      - INSERT/UPDATE/DELETE: owner ('full') only
--   2. teacher_applications.demo_lesson_subject / demo_lesson_topic
--      (chosen in the "Send written interview" dialog, saved on send)
--   3. admin_send_interview_form gains p_demo_subject / p_demo_topic,
--      validates the pair against demo_lesson_topics and stores it
--   4. track_teacher_application returns the two new columns so the
--      candidate tracking page can show the topic
--
-- The 'marketing' scope cannot invite (admin_send_interview_form already
-- rejects it) and cannot read this table (not in the SELECT policy).

-- ===========================================================================
-- 1. TOPICS TABLE
-- ===========================================================================

create table if not exists public.demo_lesson_topics (
  id          uuid primary key default gen_random_uuid(),
  subject     text not null,
  topic       text not null,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),
  unique (subject, topic)
);

alter table public.demo_lesson_topics enable row level security;

-- Readable by exactly the scopes that can send written interview forms.
drop policy if exists "demo_topics_admin_read" on public.demo_lesson_topics;
create policy "demo_topics_admin_read" on public.demo_lesson_topics
  for select to authenticated
  using (public.is_admin_scope(array['full', 'people', 'ceo']));

-- Editable by the owner only.
drop policy if exists "demo_topics_owner_insert" on public.demo_lesson_topics;
create policy "demo_topics_owner_insert" on public.demo_lesson_topics
  for insert to authenticated
  with check (public.is_admin_scope(array['full']));

drop policy if exists "demo_topics_owner_update" on public.demo_lesson_topics;
create policy "demo_topics_owner_update" on public.demo_lesson_topics
  for update to authenticated
  using (public.is_admin_scope(array['full']))
  with check (public.is_admin_scope(array['full']));

drop policy if exists "demo_topics_owner_delete" on public.demo_lesson_topics;
create policy "demo_topics_owner_delete" on public.demo_lesson_topics
  for delete to authenticated
  using (public.is_admin_scope(array['full']));

grant select, insert, update, delete on public.demo_lesson_topics to authenticated;

insert into public.demo_lesson_topics (subject, topic, sort_order) values
  ('Mathematics', 'Applications of Differentiation in Optimisation', 10),
  ('Chemistry',   'Chemical bonding and molecular shapes',           20),
  ('English',     'Rhetorical Devices and Their Effects in Persuasive Writing', 30),
  ('Biology',     'Cell Membranes and Transport Mechanisms',         40),
  ('Physics',     'Newton''s Laws of Motion and Their Applications', 50)
on conflict (subject, topic) do nothing;

-- ===========================================================================
-- 2. APPLICATION COLUMNS
-- ===========================================================================

alter table public.teacher_applications
  add column if not exists demo_lesson_subject text,
  add column if not exists demo_lesson_topic    text;

-- ===========================================================================
-- 3. admin_send_interview_form + demo lesson params
--    Same body as migration_57 plus: validate the (subject, topic) pair
--    against demo_lesson_topics and store it on the application. Passing
--    neither clears any previously stored choice (the "No demo lesson
--    note" path on a resend).
-- ===========================================================================

drop function if exists public.admin_send_interview_form(text, timestamptz, text, text);

create or replace function public.admin_send_interview_form(
  p_application_id text,
  p_submit_by       timestamptz,
  p_note            text default null,
  p_ceo_note        text default null,
  p_demo_subject    text default null,
  p_demo_topic      text default null
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_a   public.interview_assessments%rowtype;
  v_demo_subject text := nullif(btrim(coalesce(p_demo_subject, '')), '');
  v_demo_topic   text := nullif(btrim(coalesce(p_demo_topic, '')), '');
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

  -- Demo lesson: both halves must come from demo_lesson_topics as a pair.
  -- Anything else is rejected so the email can never quote a made-up topic.
  if (v_demo_subject is null) <> (v_demo_topic is null) then
    return jsonb_build_object('ok', false, 'error', 'bad_demo_lesson',
      'message', 'Choose a valid demo lesson topic.');
  end if;
  if v_demo_subject is not null and not exists (
    select 1 from public.demo_lesson_topics t
    where t.subject = v_demo_subject and t.topic = v_demo_topic
  ) then
    return jsonb_build_object('ok', false, 'error', 'bad_demo_lesson',
      'message', 'Choose a valid demo lesson topic.');
  end if;

  update public.teacher_applications
  set status = 'interview', reviewed_at = now(),
      demo_lesson_subject = v_demo_subject,
      demo_lesson_topic    = v_demo_topic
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

grant execute on function public.admin_send_interview_form(text, timestamptz, text, text, text, text) to authenticated;

-- ===========================================================================
-- 4. track_teacher_application returns the demo lesson fields so
--    track-application.html can show the topic once the invite is sent.
--    Body is the migration_61 version (throttled) + two return columns.
-- ===========================================================================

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
  ivf_form_deadline timestamptz,
  demo_lesson_subject text,
  demo_lesson_topic text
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
         least(ia.deadline_at, ia.submit_by),
         a.demo_lesson_subject,
         a.demo_lesson_topic
  from teacher_applications a
  left join public.interview_assessments ia on ia.application_id = a.id
  where upper(a.id) = upper(trim(p_ref))
    and lower(trim(a.email)) = lower(trim(p_email))
  limit 1;
end;
$$;

grant execute on function public.track_teacher_application(text, text) to anon, authenticated;

-- ===========================================================================
-- 5. VERIFICATION QUERIES (commented)
-- ===========================================================================
--
-- Topics readable by an inviting admin, hidden from everyone else:
--   set local role authenticated;  -- then impersonate via JWT in the app
--   select * from public.demo_lesson_topics order by sort_order;
--
-- Owner can edit; people/ceo cannot:
--   -- as a 'people' admin: insert into public.demo_lesson_topics(subject,topic)
--   --   values ('X','Y');  -- expect RLS error
--
-- RPC rejects a bogus topic pair:
--   select public.admin_send_interview_form('JOB-XXXX', now() + interval '1 day',
--     null, null, 'Mathematics', 'Made up topic');
--   -- expect {"ok": false, "error": "bad_demo_lesson", ...}
--
-- Tracking returns the topic:
--   select demo_lesson_subject, demo_lesson_topic
--   from public.track_teacher_application('JOB-XXXX', 'applicant@example.com');
