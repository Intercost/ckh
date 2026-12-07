-- migration_46_student_submissions_v2.sql
--
-- Fixes and extends migration_45 (which is already run - do NOT edit it):
--
--  1. BUG FIX: submit_assignment() used `if not v_answer and not v_path`
--     where both variables are text - Postgres rejects `not <text>`
--     ("argument of NOT must be type boolean, not type text"), so every
--     student submission failed with HTTP 400. The function is replaced
--     below with explicit null/empty checks.
--
--  2. File-first submissions: the flow is now "attach your work" (photos of
--     paper, PDFs, docs - up to 10 files) plus an optional short note.
--     Files live in the new submission_files table (one row per file)
--     instead of a single path on submissions. The submissions.answer
--     column now holds the optional note (max 500 chars).
--
--  3. Notifications (new `notifications` table - the bell still computes
--     its live items in js/db.js; these rows are merged in there):
--       * A trigger on assignments notifies exactly the students who can
--         see the assignment (enrolled, or tuition curriculum+grade match -
--         the same rule as the student page and submit_assignment).
--         Fires on INSERT only, plus once when the due date changes;
--         never for archived assignments. dedupe_key makes re-runs and
--         edits safe.
--       * A trigger on submissions notifies the course's teacher once per
--         student per assignment (resubmissions UPDATE the pending row and
--         never re-notify; even a graded->resubmit cycle is deduped).
--       * One-off backfill for assignments posted in the last 14 days that
--         are not archived, using ON CONFLICT DO NOTHING so it cannot
--         spam duplicates.
--
-- Idempotent: safe to run more than once, top to bottom, in the SQL editor.

-- ---------------------------------------------------------------------------
-- 1. submission_files: one row per attached file
-- ---------------------------------------------------------------------------
create table if not exists public.submission_files (
  id            uuid primary key default gen_random_uuid(),
  submission_id uuid not null references public.submissions (id) on delete cascade,
  student_id    uuid not null references public.profiles (id) on delete cascade,
  course_id     uuid references public.courses (id) on delete set null,
  file_path     text not null,
  file_name     text,
  created_at    timestamptz not null default now()
);
create index if not exists idx_submission_files_submission on public.submission_files (submission_id);
create index if not exists idx_submission_files_student on public.submission_files (student_id);

alter table public.submission_files enable row level security;

-- Students read only their own file rows, and may insert rows only for
-- files they uploaded themselves into a 'submissions' folder (same check
-- the RPC enforces). No update/delete policies: rows are maintained by the
-- security-definer submit_assignment().
drop policy if exists "submission_files_student_own" on public.submission_files;
create policy "submission_files_student_select" on public.submission_files
  for select to authenticated
  using (
    student_id = auth.uid()
    and exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'student')
  );
drop policy if exists "submission_files_student_insert" on public.submission_files;
create policy "submission_files_student_insert" on public.submission_files
  for insert to authenticated
  with check (
    student_id = auth.uid()
    and file_path like auth.uid()::text || '/%'
    and position('/submissions/' in file_path) > 0
    and exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'student')
  );

-- Teachers read files for courses they teach; admins read everything.
drop policy if exists "submission_files_staff_read" on public.submission_files;
create policy "submission_files_staff_read" on public.submission_files
  for select to authenticated
  using (
    public.is_admin()
    or exists (
      select 1 from public.courses c
      where c.id = submission_files.course_id and c.teacher_id = auth.uid()
    )
  );

-- ---------------------------------------------------------------------------
-- 2. submit_assignment: note + jsonb file list (replaces the broken version)
-- ---------------------------------------------------------------------------
drop function if exists public.submit_assignment(uuid, text, text, text);

create or replace function public.submit_assignment(
  p_assignment_id uuid,
  p_note text,
  p_files jsonb
)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  v_student public.profiles%rowtype;
  a public.assignments%rowtype;
  v_course public.courses%rowtype;
  v_course_id uuid;
  v_allowed boolean := false;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_files jsonb := coalesce(p_files, '[]'::jsonb);
  v_file_count integer;
  v_sub uuid;
  v_elem jsonb;
  v_path text;
  v_name text;
begin
  if v_me is null then
    return jsonb_build_object('success', false, 'message', 'Please sign in again.');
  end if;
  select * into v_student from public.profiles where id = v_me and role = 'student';
  if not found then
    return jsonb_build_object('success', false, 'message', 'Only students can submit assignments.');
  end if;

  select * into a from public.assignments where id = p_assignment_id;
  if not found or coalesce(a.status, '') = 'archived' then
    return jsonb_build_object('success', false, 'message', 'That assignment is not available.');
  end if;

  if char_length(coalesce(v_note, '')) > 500 then
    return jsonb_build_object('success', false, 'message', 'Your note is too long (500 characters at most).');
  end if;

  -- Normalise the file list: at most 10 entries of {path, name}.
  if jsonb_typeof(v_files) is distinct from 'array' then
    return jsonb_build_object('success', false, 'message', 'Invalid attachment list.');
  end if;
  v_file_count := jsonb_array_length(v_files);
  if v_file_count > 10 then
    return jsonb_build_object('success', false, 'message', 'You can attach at most 10 files.');
  end if;

  if v_file_count = 0 and v_note is null then
    return jsonb_build_object('success', false, 'message', 'Attach a file or write a note first.');
  end if;

  -- Every path must be a file THIS student uploaded into a 'submissions'
  -- folder of the teacher-uploads bucket, and it must exist in storage.
  for v_elem in select * from jsonb_array_elements(v_files) loop
    v_path := nullif(btrim(coalesce(v_elem ->> 'path', '')), '');
    v_name := nullif(btrim(coalesce(v_elem ->> 'name', '')), '');
    if v_path is null
       or v_path not like v_me::text || '/%'
       or position('/submissions/' in v_path) = 0
       or char_length(v_path) > 500
       or not exists (select 1 from storage.objects o where o.name = v_path) then
      return jsonb_build_object('success', false, 'message', 'One of the files could not be attached. Upload it again.');
    end if;
  end loop;

  -- Course visibility: identical rule to the student Assignments page -
  -- enrolled in the course, or (tuition) curriculum + grade match.
  if a.course_id is not null then
    select * into v_course from public.courses where id = a.course_id;
    if found then
      v_course_id := v_course.id;
      v_allowed :=
        exists (select 1 from public.course_enrollments e
                where e.student_id = v_me and e.course_id = v_course.id)
        or (
          lower(coalesce(v_student.learning_type, '')) = 'tuition'
          and public.learning_labels_match(v_course.curriculum, v_student.curriculum)
          and public.course_grade_matches(v_course.grade, v_student.grade)
        );
    end if;
  end if;
  if not v_allowed then
    -- Legacy assignments without course_id: match on course name.
    select c.id into v_course_id
    from public.courses c
    where lower(trim(c.name)) = lower(trim(a.course))
      and (
        exists (select 1 from public.course_enrollments e
                where e.student_id = v_me and e.course_id = c.id)
        or (
          lower(coalesce(v_student.learning_type, '')) = 'tuition'
          and public.learning_labels_match(c.curriculum, v_student.curriculum)
          and public.course_grade_matches(c.grade, v_student.grade)
        )
      )
    limit 1;
    v_allowed := v_course_id is not null;
  end if;
  if not v_allowed then
    return jsonb_build_object('success', false, 'message', 'That assignment is not for one of your courses.');
  end if;

  -- One pending submission per student per assignment: update it in place
  -- so a double submit / resubmit never creates duplicates.
  select s.id into v_sub
  from public.submissions s
  where s.assignment_id = a.id and s.student_id = v_me and s.status = 'pending'
  order by s.created_at desc
  limit 1;

  if v_sub is not null then
    update public.submissions
    set answer = v_note,
        attachment_path = case when v_file_count > 0
                          then (v_files -> 0 ->> 'path') else null end,
        attachment_name = case when v_file_count > 0
                          then (v_files -> 0 ->> 'name') else null end,
        submitted_at = current_date
    where id = v_sub;
    delete from public.submission_files where submission_id = v_sub;
  else
    insert into public.submissions
      (assignment, course, student, student_id, assignment_id, answer,
       attachment_path, attachment_name, status)
    values
      (a.title, coalesce(a.course, ''), v_student.name, v_me, a.id, v_note,
       case when v_file_count > 0 then (v_files -> 0 ->> 'path') else null end,
       case when v_file_count > 0 then (v_files -> 0 ->> 'name') else null end,
       'pending')
    returning id into v_sub;
  end if;

  insert into public.submission_files (submission_id, student_id, course_id, file_path, file_name)
  select v_sub, v_me, v_course_id,
         f.value ->> 'path',
         nullif(btrim(coalesce(f.value ->> 'name', '')), '')
  from jsonb_array_elements(v_files) as f(value);

  return jsonb_build_object('success', true, 'submission_id', v_sub,
                            'files', v_file_count);
end;
$$;

revoke all on function public.submit_assignment(uuid, text, jsonb) from public;
grant execute on function public.submit_assignment(uuid, text, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. notifications table (read by the bell via getPortalNotificationItems)
-- ---------------------------------------------------------------------------
create table if not exists public.notifications (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles (id) on delete cascade,
  kind        text not null,
  title       text not null,
  detail      text,
  href        text,
  dedupe_key  text not null default '',
  created_at  timestamptz not null default now()
);
create unique index if not exists notifications_user_dedupe
  on public.notifications (user_id, dedupe_key);
create index if not exists notifications_user_recent
  on public.notifications (user_id, created_at desc);

alter table public.notifications enable row level security;

-- Users read only their own notifications. There are deliberately NO
-- insert/update/delete policies: rows are written exclusively by the
-- security-definer triggers below (and the SQL editor).
drop policy if exists "notifications_own_read" on public.notifications;
create policy "notifications_own_read" on public.notifications
  for select to authenticated
  using (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- 4. Which students can see an assignment (same rule as the portal page)
-- ---------------------------------------------------------------------------
create or replace function public.students_who_can_see_assignment(p_assignment_id uuid)
returns setof uuid
language plpgsql stable security definer set search_path = public as $$
declare
  a public.assignments%rowtype;
  v_course_id uuid;
begin
  select * into a from public.assignments where id = p_assignment_id;
  if not found then return; end if;

  if a.course_id is not null then
    v_course_id := a.course_id;
  else
    select c.id into v_course_id
    from public.courses c
    where lower(trim(c.name)) = lower(trim(a.course))
    limit 1;
  end if;
  if v_course_id is null then return; end if;

  return query
    select e.student_id
    from public.course_enrollments e
    where e.course_id = v_course_id
    union
    select p.id
    from public.profiles p
    where p.role = 'student'
      and lower(coalesce(p.learning_type, '')) = 'tuition'
      and exists (
        select 1 from public.courses c
        where c.id = v_course_id
          and public.learning_labels_match(c.curriculum, p.curriculum)
          and public.course_grade_matches(c.grade, p.grade)
      );
end;
$$;

revoke all on function public.students_who_can_see_assignment(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Trigger: notify students when an assignment is posted / due date moves
-- ---------------------------------------------------------------------------
create or replace function public.notify_assignment_change()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_student uuid;
  v_due text;
  v_title text;
  v_kind text;
  v_dedupe text;
begin
  if coalesce(new.status, '') = 'archived' then return new; end if;

  if tg_op = 'UPDATE' then
    -- Only a real due-date change notifies; nothing else about edits does.
    if new.due_date is not distinct from old.due_date then return new; end if;
    v_kind := 'assignment_due';
    v_dedupe := 'assignment-due-' || new.id || '-' || coalesce(new.due_date::text, 'none');
    v_title := 'Due date updated: ' || new.title;
  else
    v_kind := 'assignment';
    v_dedupe := 'assignment-' || new.id;
    v_title := 'New assignment: ' || new.title;
  end if;

  v_due := case when new.due_date is not null
                then ' - due ' || to_char(new.due_date, 'DD Mon YYYY') else '' end;

  for v_student in select public.students_who_can_see_assignment(new.id) loop
    insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
    values (
      v_student, v_kind, v_title,
      coalesce(nullif(new.course, ''), 'Your course') || v_due,
      'assignments.html', v_dedupe
    )
    on conflict (user_id, dedupe_key) do nothing;
  end loop;
  return new;
end;
$$;

drop trigger if exists trg_notify_assignment_posted on public.assignments;
create trigger trg_notify_assignment_posted
  after insert or update of due_date on public.assignments
  for each row execute procedure public.notify_assignment_change();

-- ---------------------------------------------------------------------------
-- 6. Trigger: notify the course teacher when a student submits
-- ---------------------------------------------------------------------------
create or replace function public.notify_submission_received()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_assignment public.assignments%rowtype;
  v_course_id uuid;
  v_teacher uuid;
  v_assign_key text;
  v_student_key text;
begin
  -- Resolve the assignment (FK first, legacy course+title text fallback).
  if new.assignment_id is not null then
    select * into v_assignment from public.assignments where id = new.assignment_id;
  end if;
  if v_assignment.id is null then
    select * into v_assignment from public.assignments
    where course = new.course and title = new.assignment
    order by created_at desc limit 1;
  end if;
  if v_assignment.id is null then return new; end if;

  -- Resolve the course and its teacher.
  if v_assignment.course_id is not null then
    v_course_id := v_assignment.course_id;
  else
    select c.id into v_course_id from public.courses c
    where lower(trim(c.name)) = lower(trim(coalesce(v_assignment.course, new.course)))
    limit 1;
  end if;
  if v_course_id is not null then
    select c.teacher_id into v_teacher from public.courses c where c.id = v_course_id;
  end if;
  if v_teacher is null then return new; end if;

  v_assign_key := coalesce(v_assignment.id::text, new.course || '~' || new.assignment);
  v_student_key := coalesce(new.student_id::text, lower(trim(new.student)));

  insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
  values (
    v_teacher, 'submission',
    'New submission: ' || v_assignment.title,
    coalesce(new.student, 'A student') || ' submitted work' ||
      case when new.attachment_name is not null then ' (' || new.attachment_name || ')' else '' end,
    'assignments.html',
    'submission-' || v_assign_key || '-' || v_student_key
  )
  on conflict (user_id, dedupe_key) do nothing;
  return new;
end;
$$;

drop trigger if exists trg_notify_submission on public.submissions;
create trigger trg_notify_submission
  after insert on public.submissions
  for each row execute procedure public.notify_submission_received();

-- ---------------------------------------------------------------------------
-- 7. Backfill: assignments posted in the last 14 days that are not archived
--    (dedupe_key makes this safe to re-run - existing rows are skipped)
-- ---------------------------------------------------------------------------
do $$
declare
  v_assignment record;
  v_student uuid;
begin
  for v_assignment in
    select id, title, course, due_date
    from public.assignments
    where coalesce(status, '') <> 'archived'
      and created_at > now() - interval '14 days'
  loop
    for v_student in select public.students_who_can_see_assignment(v_assignment.id) loop
      insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
      values (
        v_student, 'assignment',
        'New assignment: ' || v_assignment.title,
        coalesce(nullif(v_assignment.course, ''), 'Your course') ||
          case when v_assignment.due_date is not null
               then ' - due ' || to_char(v_assignment.due_date, 'DD Mon YYYY') else '' end,
        'assignments.html',
        'assignment-' || v_assignment.id
      )
      on conflict (user_id, dedupe_key) do nothing;
    end loop;
  end loop;
end;
$$;
