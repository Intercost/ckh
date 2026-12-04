-- Course rows are now assigned to one curriculum and one grade so students
-- only see subjects prepared for their cohort.
alter table courses add column if not exists curriculum text;
alter table courses add column if not exists grade text;

-- After running this migration, edit each subject in Admin > Academics and
-- set its curriculum and grade. Unassigned subjects are hidden from students.


-- Apply the same approval/payment gate at the database layer for student learning data.
create or replace function public.student_portal_unlocked()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    not exists (
      select 1 from admissions a
      left join profiles p on p.id = auth.uid()
      where a.student_id = auth.uid()
         or (p.email is not null and lower(a.email) = lower(p.email))
    )
    or exists (
      select 1 from admissions a
      left join profiles p on p.id = auth.uid()
      where (a.student_id = auth.uid() or (p.email is not null and lower(a.email) = lower(p.email)))
        and a.status = 'approved'
        and a.deposit_paid = true
        and not exists (
          select 1 from admissions newer
          where (newer.student_id = auth.uid() or (p.email is not null and lower(newer.email) = lower(p.email)))
            and (newer.submitted_at, newer.id) > (a.submitted_at, a.id)
        )
    ));
$$;

drop policy if exists "courses_read" on courses;
create policy "courses_read" on courses for select using (is_staff() or student_portal_unlocked());
drop policy if exists "announcements_read" on announcements;
create policy "announcements_read" on announcements for select using (is_staff() or student_portal_unlocked());
drop policy if exists "assignments_read" on assignments;
create policy "assignments_read" on assignments for select using (is_staff() or student_portal_unlocked());
drop policy if exists "submissions_read" on submissions;
create policy "submissions_read" on submissions for select using (is_staff() or student_portal_unlocked());
drop policy if exists "grades_read" on grades;
create policy "grades_read" on grades for select using (is_staff() or student_portal_unlocked());
drop policy if exists "lesson_plans_read" on lesson_plans;
create policy "lesson_plans_read" on lesson_plans for select using (is_staff() or student_portal_unlocked());
drop policy if exists "quizzes_read" on quizzes;
create policy "quizzes_read" on quizzes for select using (is_staff() or student_portal_unlocked());
drop policy if exists "attendance_read" on attendance;
create policy "attendance_read" on attendance for select using (is_staff() or student_portal_unlocked());
drop policy if exists "fees_read" on fees;
create policy "fees_read" on fees for select using (is_staff() or student_portal_unlocked());
drop policy if exists "calendar_read" on academic_calendar;
create policy "calendar_read" on academic_calendar for select using (is_staff() or student_portal_unlocked());
drop policy if exists "timetable_read" on timetable;
create policy "timetable_read" on timetable for select using (is_staff() or student_portal_unlocked());
