-- migration_51_parent_portal_assignments.sql
--
-- Parent portal fixes (requested after reviewing the portal with a test
-- parent account):
--
--  1. parent_can_see_course() only knew about course_enrollments, so a
--     TUITION student (who is never enrolled) showed the parent an empty
--     portal: no courses, no assignments. It now also returns true when a
--     linked child is a tuition student and the course matches their
--     curriculum + grade - the same rule the student portal uses
--     (learningLabelsMatch in js/db.js).
--
--  2. submissions / submission_files had NO parent read policy at all,
--     so parents could never see whether their child submitted work or
--     what grade/feedback it got. Parents may now SELECT rows for their
--     own linked children only.
--
--  3. Storage: parents may read files a child uploaded into a course's
--     'submissions' folder (path <student_id>/<course_id>/submissions/...),
--     so the Grades page can offer View/Download on submitted work.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_50.

-- ---------------------------------------------------------------------------
-- 1. Courses a parent may see: enrolled children + tuition-matched children
-- ---------------------------------------------------------------------------
create or replace function public.parent_can_see_course(p_course uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1
    from public.course_enrollments e
    join public.parent_students ps on ps.student_id = e.student_id
    where e.course_id = p_course and ps.parent_id = auth.uid()
  )
  or exists (
    select 1
    from public.parent_students ps
    join public.profiles st on st.id = ps.student_id
    join public.courses c on c.id = p_course
    where ps.parent_id = auth.uid()
      and lower(coalesce(st.learning_type, '')) = 'tuition'
      and public.learning_labels_match(st.curriculum, c.curriculum)
      and (
        c.grade is null
        or btrim(c.grade) = ''
        or public.learning_labels_match(c.grade, st.grade)
      )
  );
$$;

-- ---------------------------------------------------------------------------
-- 2. Parents read their children's submissions and submission files
-- ---------------------------------------------------------------------------
drop policy if exists "submissions_parent_read" on public.submissions;
create policy "submissions_parent_read" on public.submissions
  for select using (public.is_parent_of(student_id));

drop policy if exists "submission_files_parent_read" on public.submission_files;
create policy "submission_files_parent_read" on public.submission_files
  for select using (public.is_parent_of(student_id));

-- Older assignments have no course_id and are matched by course name instead
-- (the same fallback the student portal uses). Let parents read those too
-- when the named course is one their child can see.
drop policy if exists "assignments_parent_read_by_name" on public.assignments;
create policy "assignments_parent_read_by_name" on public.assignments
  for select using (
    course_id is null and exists (
      select 1 from public.courses c
      where c.name = assignments.course and public.parent_can_see_course(c.id)
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Storage: parent may open/download files the child submitted
--    (teacher-uploads bucket, <student_id>/<course_id>/submissions/...)
-- ---------------------------------------------------------------------------
drop policy if exists "teacher_uploads_parent_submission_read" on storage.objects;
create policy "teacher_uploads_parent_submission_read"
on storage.objects for select to authenticated
using (
  bucket_id = 'teacher-uploads'
  and (storage.foldername(objects.name))[3] = 'submissions'
  and exists (
    select 1 from public.parent_students ps
    where ps.parent_id = auth.uid()
      and ps.student_id::text = (storage.foldername(objects.name))[1]
  )
);
