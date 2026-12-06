-- migration_33_teacher_levels_recordings_cleanup.sql
--
-- Round 3 changes:
--  1. teacher_applications.teaching_levels jsonb - the grades/years/levels a
--     teacher says they will teach for each selected subject (vacancy).
--  2. apply_for_vacancies() gains p_teaching_levels and p_registration_doc:
--     levels are required for every vacancy applied for, and a teacher
--     registration certificate (TSC) document is required - either reused
--     from the teacher's earlier application or uploaded with this call.
--  3. lesson_recordings: students may only read recordings for subjects
--     they are actually enrolled in (matched on subject + grade against
--     their course enrolments). Admins and the recording teacher are
--     unchanged. Deletes were already impossible for browsers (no delete
--     policy exists - every write goes through the lesson-uploads Edge
--     Function, which is now admin-only for deletes).
--
-- Idempotent: safe to re-run in the Supabase SQL editor.

-- ---------------------------------------------------------------------------
-- 1. teaching_levels column
-- ---------------------------------------------------------------------------
alter table public.teacher_applications
  add column if not exists teaching_levels jsonb;

-- ---------------------------------------------------------------------------
-- 2. apply_for_vacancies with teaching levels + registration certificate
-- ---------------------------------------------------------------------------
drop function if exists public.apply_for_vacancies(uuid[], text);

create or replace function public.apply_for_vacancies(
  p_vacancy_ids uuid[],
  p_notes text,
  p_teaching_levels jsonb default null,
  p_registration_doc jsonb default null
)
returns table (reference text, created integer, skipped jsonb)
language plpgsql security definer set search_path = public
as $$
declare
  v_teacher public.profiles%rowtype;
  v_email text;
  v_today_start timestamptz;
  v_apps_today integer;
  v_remaining integer;
  v_id uuid;
  v_course public.cert_courses%rowtype;
  v_reason text;
  v_candidates uuid[] := '{}';
  v_ids uuid[];
  v_skipped jsonb := '[]'::jsonb;
  v_prev public.teacher_applications%rowtype;
  v_ref text;
  v_attempts integer;
  v_names text;
  v_curricula text;
  v_levels jsonb := '{}'::jsonb;
  v_docs jsonb;
  v_has_cert boolean;
  v_level_entry jsonb;
  v_level_missing boolean;
  v_vacancy_name text;
begin
  select * into v_teacher from public.profiles where id = auth.uid();
  if not found or v_teacher.role is distinct from 'teacher' then
    raise exception 'Only teachers can apply for vacancies.';
  end if;
  v_email := lower(coalesce(v_teacher.email, ''));

  -- Rate limit: at most 5 applications per teacher per day (Nairobi date).
  v_today_start := ((now() at time zone 'Africa/Nairobi')::date)::timestamp at time zone 'Africa/Nairobi';
  select count(*) into v_apps_today
  from public.teacher_applications ta
  where lower(coalesce(ta.email, '')) = v_email
    and ta.submitted_at >= v_today_start;
  v_remaining := greatest(0, 5 - v_apps_today);

  -- Validate every requested vacancy; keep the appliable ones.
  select coalesce(array_agg(distinct x), '{}') into v_ids
  from unnest(coalesce(p_vacancy_ids, '{}')) as x;
  foreach v_id in array v_ids loop
    v_reason := public.teacher_vacancy_skip_reason(v_id);
    if v_reason is null then
      if coalesce(array_length(v_candidates, 1), 0) < v_remaining then
        v_candidates := v_candidates || v_id;
      else
        select * into v_course from public.cert_courses where id = v_id;
        v_skipped := v_skipped || jsonb_build_object('id', v_id, 'name', coalesce(v_course.name, 'Vacancy'), 'reason', 'daily_limit');
      end if;
    else
      select * into v_course from public.cert_courses where id = v_id;
      v_skipped := v_skipped || jsonb_build_object('id', v_id, 'name', coalesce(v_course.name, 'Vacancy'), 'reason', v_reason);
    end if;
  end loop;

  if coalesce(array_length(v_candidates, 1), 0) = 0 then
    reference := null;
    created := 0;
    skipped := v_skipped;
    return next;
    return;
  end if;

  -- Every vacancy being applied for needs at least one teaching level.
  foreach v_id in array v_candidates loop
    v_level_entry := coalesce(p_teaching_levels, '{}'::jsonb) -> v_id::text;
    v_level_missing := case
      when jsonb_typeof(v_level_entry) is distinct from 'array' then true
      else jsonb_array_length(v_level_entry) = 0
    end;
    if v_level_missing then
      select name into v_vacancy_name from public.cert_courses where id = v_id;
      raise exception 'Choose at least one level (year/grade) you will teach for %.', coalesce(v_vacancy_name, 'each selected vacancy');
    end if;
    v_levels := v_levels || jsonb_build_object(v_id::text, v_level_entry);
  end loop;

  -- Reuse TSC number, qualifications and documents from the teacher's most
  -- recent earlier application, when one exists.
  select * into v_prev
  from public.teacher_applications ta
  where lower(coalesce(ta.email, '')) = v_email
  order by ta.submitted_at desc
  limit 1;

  -- A teacher registration certificate is required. It counts as present
  -- when a document is tagged kind='registration_certificate' or is clearly
  -- named as one (covers applications made before the tag existed).
  v_docs := coalesce(v_prev.documents, '[]'::jsonb);
  select exists (
    select 1 from jsonb_array_elements(v_docs) d
    where d ->> 'kind' = 'registration_certificate'
       or (d ->> 'name') ~* '(registration|tsc)'
  ) into v_has_cert;

  if not v_has_cert then
    if p_registration_doc is not null
       and nullif(btrim(coalesce(p_registration_doc ->> 'path', '')), '') is not null then
      v_docs := v_docs || jsonb_build_array(jsonb_build_object(
        'name', coalesce(nullif(btrim(p_registration_doc ->> 'name'), ''), 'Teacher registration certificate (TSC)'),
        'path', p_registration_doc ->> 'path',
        'type', coalesce(p_registration_doc ->> 'type', ''),
        'kind', 'registration_certificate'
      ));
      v_has_cert := true;
    end if;
  end if;

  if not v_has_cert then
    raise exception 'A teacher registration certificate (TSC) is required. Please upload it before applying for vacancies.';
  end if;

  -- Same labelling the public apply-teacher form uses:
  -- cert_course_name = "Name (Curriculum)" joined with ", ".
  select string_agg(c.name || case when c.curriculum is not null and c.curriculum <> ''
                                   then ' (' || c.curriculum || ')' else '' end, ', '),
         (select string_agg(distinct c2.curriculum, ', ')
          from public.cert_courses c2
          where c2.id = any (v_candidates) and c2.curriculum is not null and c2.curriculum <> '')
  into v_names, v_curricula
  from public.cert_courses c
  where c.id = any (v_candidates);

  -- Unique JOB-#### reference.
  v_attempts := 0;
  loop
    v_attempts := v_attempts + 1;
    v_ref := 'JOB-' || lpad((floor(random() * 9000) + 1000)::int::text, 4, '0');
    exit when not exists (select 1 from public.teacher_applications where id = v_ref);
    if v_attempts > 50 then
      raise exception 'Could not generate a unique application reference. Please try again.';
    end if;
  end loop;

  insert into public.teacher_applications (
    id, name, email, phone,
    cert_course_id, cert_course_ids, cert_course_name, curriculum,
    qualifications, documents, tsc_number, notes, status, teaching_levels
  ) values (
    v_ref,
    v_teacher.name,
    v_teacher.email,
    v_teacher.phone,
    v_candidates[1],
    v_candidates,
    v_names,
    v_curricula,
    coalesce(v_prev.qualifications, ''),
    v_docs,
    v_prev.tsc_number,
    nullif(btrim(coalesce(p_notes, '')), ''),
    'pending',
    v_levels
  );

  reference := v_ref;
  created := coalesce(array_length(v_candidates, 1), 0);
  skipped := v_skipped;
  return next;
end;
$$;

revoke all on function public.apply_for_vacancies(uuid[], text, jsonb, jsonb) from public;
grant execute on function public.apply_for_vacancies(uuid[], text, jsonb, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. lesson_recordings: students (and parents, for their own children) only
--    see recordings for subjects they are actually enrolled in
-- ---------------------------------------------------------------------------
create or replace function public.can_view_recording_for_student(p_student uuid, p_subject text, p_grade text)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
    from public.course_enrollments e
    join public.courses c on c.id = e.course_id
    where e.student_id = p_student
      and (
        -- Subject given: it must match an enrolled course name, and the
        -- grade must match whenever both sides specify one.
        (nullif(btrim(coalesce(p_subject, '')), '') is not null
          and public.learning_labels_match(c.name, p_subject)
          and (nullif(btrim(coalesce(p_grade, '')), '') is null
               or nullif(btrim(coalesce(c.grade, '')), '') is null
               or public.course_grade_matches(c.grade, p_grade)))
        -- No subject: fall back to the grade alone.
        or (nullif(btrim(coalesce(p_subject, '')), '') is null
            and nullif(btrim(coalesce(p_grade, '')), '') is not null
            and public.course_grade_matches(c.grade, p_grade))
        -- Neither given: cannot restrict, allow.
        or (nullif(btrim(coalesce(p_subject, '')), '') is null
            and nullif(btrim(coalesce(p_grade, '')), '') is null)
      )
  );
$$;

revoke all on function public.can_view_recording_for_student(uuid, text, text) from public;
grant execute on function public.can_view_recording_for_student(uuid, text, text) to authenticated;

create or replace function public.student_can_view_recording(p_subject text, p_grade text)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.student_portal_unlocked()
     and public.can_view_recording_for_student(auth.uid(), p_subject, p_grade);
$$;

revoke all on function public.student_can_view_recording(text, text) from public;
grant execute on function public.student_can_view_recording(text, text) to authenticated;

drop policy if exists "lesson_recordings_read" on public.lesson_recordings;
create policy "lesson_recordings_read" on public.lesson_recordings
  for select using (
    public.is_admin()
    or (public.is_teacher() and teacher_id = auth.uid())
    or (public.student_portal_unlocked() and public.student_can_view_recording(subject, grade))
  );

-- Parents previously saw every recording; now scoped to recordings for
-- subjects/grades their own children are enrolled in (same rule as students).
drop policy if exists lesson_recordings_parent_read on public.lesson_recordings;
create policy lesson_recordings_parent_read on public.lesson_recordings
  for select using (
    public.is_parent() and exists (
      select 1
      from public.parent_students ps
      where ps.parent_id = auth.uid()
        and public.can_view_recording_for_student(ps.student_id, lesson_recordings.subject, lesson_recordings.grade)
    )
  );

-- NOTE on deletes: lesson_recordings has no insert/update/delete policies at
-- all, so browsers can never delete rows directly - every write goes through
-- the lesson-uploads Edge Function (service role). That function now only
-- allows role='admin' to delete (previously the uploading teacher could too).
-- Files live in Google Drive, not Supabase Storage, so "delete" removes the
-- Drive file and the row together. A recording still being uploaded is just
-- an unfinished resumable session on Google's side; it never becomes a row,
-- so there is nothing to clean up.

-- ---------------------------------------------------------------------------
-- 4. Coding curriculum fees
--    curriculum_term_fees only allowed the 5 school curricula x KS1-KS5.
--    Coding is priced per level (Beginner / Intermediate / Advanced) instead
--    of per Key Stage, so the checks are widened and three empty rows are
--    seeded - the admin enters the amounts on admin/finance.html.
-- ---------------------------------------------------------------------------
alter table public.curriculum_term_fees
  drop constraint if exists curriculum_term_fees_curriculum_key_check;
alter table public.curriculum_term_fees
  drop constraint if exists curriculum_term_fees_key_stage_check;

alter table public.curriculum_term_fees
  add constraint curriculum_term_fees_curriculum_key_check
  check (curriculum_key in ('cambridge','pearson','ib','american','cbc','coding')) not valid;
alter table public.curriculum_term_fees
  add constraint curriculum_term_fees_key_stage_check
  -- Superset of migration_34's list so this migration can run before OR after
  -- it. NOT VALID: enforces new writes but does not scan existing rows, so it
  -- cannot fail on fee rows that were seeded before this constraint existed.
  check (key_stage in ('KS1','KS2','KS3','KS4','KS5','Beginner','Intermediate','Advanced','Robotics & Coding','Python Programming')) not valid;

insert into public.curriculum_term_fees (curriculum_key, key_stage, term_fee_kes, deposit_percent)
select 'coding', stage, 0, 50
from (values ('Beginner'), ('Intermediate'), ('Advanced')) as s(stage)
on conflict (curriculum_key, key_stage) do nothing;

-- ---------------------------------------------------------------------------
-- 5. "Request more info" workflow for teacher applications
--    - admin_note_history jsonb: short audit trail of admin notes / responses
--    - info_request_count / info_response_count: let the admin bell show
--      "N applicants replied with documents" (responses outnumbering the
--      requests still open).
--    - respond_to_more_info(): the public/teacher-facing RPC an applicant
--      uses to attach the requested documents. It verifies reference + email
--      exactly like track_teacher_application, appends to documents, and
--      moves the application back to 'pending'.
-- ---------------------------------------------------------------------------
alter table public.teacher_applications
  add column if not exists admin_note_history jsonb not null default '[]'::jsonb,
  add column if not exists info_request_count integer not null default 0,
  add column if not exists info_response_count integer not null default 0;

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

  -- Only accept document entries that look like {name, path} uploads into the
  -- applications storage bucket.
  if p_documents is not null and jsonb_typeof(p_documents) = 'array' then
    for v_doc in select * from jsonb_array_elements(p_documents) loop
      if nullif(btrim(coalesce(v_doc ->> 'path', '')), '') is not null
         and (v_doc ->> 'path') like 'teachers/%' then
        v_new_docs := v_new_docs || jsonb_build_array(jsonb_build_object(
          'name', coalesce(nullif(btrim(v_doc ->> 'name'), ''), 'Document'),
          'path', v_doc ->> 'path',
          'type', coalesce(v_doc ->> 'type', ''),
          'kind', coalesce(v_doc ->> 'kind', '')
        ));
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
