-- migration_45_student_submissions.sql
--
-- Student assignment submissions (December 2026):
--
--  Until now the student portal had NO way to submit work: the
--  submissions table was staff-write only and no student UI existed.
--
--  1. submissions gains student_id (real link to profiles), answer (the
--     student's text reply) and attachment_path/attachment_name (a file
--     the student uploaded to the teacher-uploads bucket under
--     {studentId}/{courseId}/submissions/...).
--
--  2. submissions_read is tightened: unlocked students may only read
--     THEIR OWN submissions (matched by student_id, with a legacy
--     name-based fallback for rows written before student_id existed).
--     Staff (teachers/admins) still read everything. Previously ANY
--     unlocked student could read every submission including grades.
--
--  3. submit_assignment(...) RPC: the only way a student creates or
--     updates a submission. Validates the assignment is visible to that
--     student (enrolled course, or tuition curriculum+grade match - the
--     same rule the Assignments page uses), requires an answer and/or an
--     attachment, verifies the attachment is a file the student uploaded
--     themselves into a 'submissions' folder, and updates the existing
--     pending submission instead of creating duplicates.
--
--  4. Storage policies on teacher-uploads for the 'submissions' category:
--     students may INSERT into their own {uid}/{courseId}/submissions/
--     folder for a course they can see, and READ their own files back;
--     the teacher of that course (and admins) may read them for review.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_36_assignments_cleanup.sql and migration_43.

-- ---------------------------------------------------------------------------
-- 1. submissions columns
-- ---------------------------------------------------------------------------
alter table public.submissions
  add column if not exists student_id uuid references public.profiles (id) on delete set null,
  add column if not exists answer text,
  add column if not exists attachment_path text,
  add column if not exists attachment_name text;

create index if not exists idx_submissions_student_id on public.submissions (student_id);

-- Backfill student_id for existing rows (match on the stored name).
update public.submissions s
set student_id = p.id
from public.profiles p
where s.student_id is null
  and lower(trim(p.name)) = lower(trim(s.student))
  and p.role = 'student';

-- ---------------------------------------------------------------------------
-- 2. Students read only their own submissions
-- ---------------------------------------------------------------------------
drop policy if exists "submissions_read" on public.submissions;
create policy "submissions_read" on public.submissions for select using (
  public.is_staff()
  or (
    public.student_portal_unlocked()
    and (
      student_id = auth.uid()
      or (
        student_id is null
        and student = (select p.name from public.profiles p where p.id = auth.uid())
      )
    )
  )
);

-- submissions_write stays staff-only: students go through submit_assignment().

-- ---------------------------------------------------------------------------
-- 3. submit_assignment RPC
-- ---------------------------------------------------------------------------
create or replace function public.submit_assignment(
  p_assignment_id uuid,
  p_answer text,
  p_attachment_path text,
  p_attachment_name text
)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  v_student public.profiles%rowtype;
  a public.assignments%rowtype;
  v_course public.courses%rowtype;
  v_allowed boolean := false;
  v_answer text := nullif(trim(coalesce(p_answer, '')), '');
  v_path text := nullif(trim(coalesce(p_attachment_path, '')), '');
  v_name text := nullif(trim(coalesce(p_attachment_name, '')), '');
  v_sub uuid;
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

  if char_length(coalesce(v_answer, '')) > 4000 then
    return jsonb_build_object('success', false, 'message', 'Your answer is too long (4000 characters at most).');
  end if;
  if v_path is not null and char_length(v_path) > 500 then
    return jsonb_build_object('success', false, 'message', 'Invalid attachment.');
  end if;
  if not v_answer and not v_path then
    return jsonb_build_object('success', false, 'message', 'Write an answer or attach a file first.');
  end if;

  -- The attachment must be a file THIS student uploaded into a
  -- 'submissions' folder of the teacher-uploads bucket.
  if v_path is not null then
    if v_path not like v_me::text || '/%' or position('/submissions/' in v_path) = 0
       or not exists (select 1 from storage.objects o where o.name = v_path) then
      return jsonb_build_object('success', false, 'message', 'That file could not be attached. Upload it again.');
    end if;
  end if;

  -- Course visibility: identical rule to the student Assignments page -
  -- enrolled in the course, or (tuition) curriculum + grade match.
  if a.course_id is not null then
    select * into v_course from public.courses where id = a.course_id;
    if found then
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
    v_allowed := exists (
      select 1 from public.courses c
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
    );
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
    set answer = v_answer,
        attachment_path = v_path,
        attachment_name = v_name,
        submitted_at = current_date
    where id = v_sub;
  else
    insert into public.submissions
      (assignment, course, student, student_id, assignment_id, answer,
       attachment_path, attachment_name, status)
    values
      (a.title, coalesce(a.course, ''), v_student.name, v_me, a.id, v_answer,
       v_path, v_name, 'pending')
    returning id into v_sub;
  end if;

  return jsonb_build_object('success', true, 'submission_id', v_sub);
end;
$$;

revoke all on function public.submit_assignment(uuid, text, text, text) from public;
grant execute on function public.submit_assignment(uuid, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Storage: students upload/read their own 'submissions' files; the
--    course's teacher (and admins) can read them for review.
-- ---------------------------------------------------------------------------
-- INSERT: own {uid}/{courseId}/submissions/ folder for a course the student
-- can see (enrolled, or tuition curriculum+grade match).
drop policy if exists "teacher_uploads_student_submission_insert" on storage.objects;
create policy "teacher_uploads_student_submission_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'teacher-uploads'
    and (storage.foldername(objects.name))[1] = auth.uid()::text
    and (storage.foldername(objects.name))[3] = 'submissions'
    and exists (
      select 1
      from public.profiles p
      join public.courses c on c.id::text = (storage.foldername(objects.name))[2]
      where p.id = auth.uid()
        and p.role = 'student'
        and (
          exists (
            select 1 from public.course_enrollments e
            where e.course_id = c.id and e.student_id = auth.uid()
          )
          or (
            lower(coalesce(p.learning_type, '')) = 'tuition'
            and public.learning_labels_match(c.curriculum, p.curriculum)
            and public.course_grade_matches(c.grade, p.grade)
          )
        )
    )
  );

-- SELECT: add two cases to the existing read policy - the uploader reads
-- their own files, and the teacher of the course reads submissions for
-- review. Kept as a separate permissive policy so the original stays intact.
drop policy if exists "teacher_uploads_submission_read" on storage.objects;
create policy "teacher_uploads_submission_read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'teacher-uploads'
    and (storage.foldername(objects.name))[3] = 'submissions'
    and (
      public.is_admin()
      or (storage.foldername(objects.name))[1] = auth.uid()::text
      or exists (
        select 1 from public.courses c
        where c.id::text = (storage.foldername(objects.name))[2]
          and c.teacher_id = auth.uid()
      )
    )
  );
