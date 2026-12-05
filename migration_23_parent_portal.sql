-- Parent portal, step 2 of 2: link parents to students and let a parent read
-- ONLY their own children's data. Run migration_22_parent_role.sql first.
--
-- Design notes
--  * Nothing existing is replaced. Every policy below is ADDED next to the
--    current ones (Postgres ORs policies together), so students, teachers and
--    admins keep exactly the access they have today.
--  * A parent can only read; they cannot change anything except their own profile.
--  * Attendance is stored as one row per class holding every student's status,
--    so it is exposed through a function that returns only the child's entries.
-- Safe to run more than once.

-- ---------------------------------------------------------------------
-- 1. Parent <-> student links
-- ---------------------------------------------------------------------
create table if not exists public.parent_students (
  id            uuid primary key default gen_random_uuid(),
  parent_id     uuid not null references public.profiles (id) on delete cascade,
  student_id    uuid not null references public.profiles (id) on delete cascade,
  relationship  text,
  is_primary    boolean not null default false,
  created_at    timestamptz not null default now(),
  unique (parent_id, student_id)
);
create index if not exists parent_students_student on public.parent_students (student_id);

alter table public.parent_students enable row level security;

drop policy if exists parent_students_read on public.parent_students;
create policy parent_students_read on public.parent_students
  for select using (parent_id = auth.uid() or public.is_staff());

drop policy if exists parent_students_admin_write on public.parent_students;
create policy parent_students_admin_write on public.parent_students
  for all using (public.is_admin()) with check (public.is_admin());

-- ---------------------------------------------------------------------
-- 2. Helper functions (security definer, so policies never recurse)
-- ---------------------------------------------------------------------
create or replace function public.is_parent()
returns boolean language sql stable security definer set search_path = public as $$
  select public.current_role() = 'parent';
$$;

create or replace function public.is_parent_of(p_student uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.parent_students ps
    where ps.parent_id = auth.uid() and ps.student_id = p_student
  );
$$;

-- gradebook.student_id is text (not always a uuid), so compare as text.
create or replace function public.is_parent_of_text(p_student text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.parent_students ps
    where ps.parent_id = auth.uid() and ps.student_id::text = p_student
  );
$$;

-- True when one of the parent's children is enrolled in this course.
create or replace function public.parent_can_see_course(p_course uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1
    from public.course_enrollments e
    join public.parent_students ps on ps.student_id = e.student_id
    where e.course_id = p_course and ps.parent_id = auth.uid()
  );
$$;

-- ---------------------------------------------------------------------
-- 3. Read access to the child's own data
-- ---------------------------------------------------------------------
drop policy if exists profiles_parent_read_children on public.profiles;
create policy profiles_parent_read_children on public.profiles
  for select using (public.is_parent_of(id));

drop policy if exists admissions_parent_read on public.admissions;
create policy admissions_parent_read on public.admissions
  for select using (public.is_parent_of(student_id));

drop policy if exists course_enrollments_parent_read on public.course_enrollments;
create policy course_enrollments_parent_read on public.course_enrollments
  for select using (public.is_parent_of(student_id));

drop policy if exists courses_parent_read on public.courses;
create policy courses_parent_read on public.courses
  for select using (public.parent_can_see_course(id));

drop policy if exists gradebook_parent_read on public.gradebook;
create policy gradebook_parent_read on public.gradebook
  for select using (public.is_parent_of_text(student_id));

drop policy if exists assignments_parent_read on public.assignments;
create policy assignments_parent_read on public.assignments
  for select using (course_id is not null and public.parent_can_see_course(course_id));

drop policy if exists announcements_parent_read on public.announcements;
create policy announcements_parent_read on public.announcements
  for select using (public.is_parent());

drop policy if exists semester_fees_parent_read on public.semester_fee_payments;
create policy semester_fees_parent_read on public.semester_fee_payments
  for select using (public.is_parent_of(student_id));

-- Tables from later migrations: only add the policy if the table exists.
do $$
begin
  if to_regclass('public.tuition_lesson_packages') is not null then
    execute 'drop policy if exists tuition_packages_parent_read on public.tuition_lesson_packages';
    execute 'create policy tuition_packages_parent_read on public.tuition_lesson_packages
             for select using (public.is_parent_of(student_id))';
  end if;

  if to_regclass('public.tuition_semester_balance_payments') is not null then
    execute 'drop policy if exists tuition_balance_parent_read on public.tuition_semester_balance_payments';
    execute 'create policy tuition_balance_parent_read on public.tuition_semester_balance_payments
             for select using (public.is_parent_of(student_id))';
  end if;

  if to_regclass('public.tuition_bookings') is not null then
    execute 'drop policy if exists tuition_bookings_parent_read on public.tuition_bookings';
    execute 'create policy tuition_bookings_parent_read on public.tuition_bookings
             for select using (public.is_parent_of(student_id))';
  end if;

  if to_regclass('public.timetable') is not null then
    execute 'drop policy if exists timetable_parent_read on public.timetable';
    execute 'create policy timetable_parent_read on public.timetable
             for select using (course_id is not null and public.parent_can_see_course(course_id))';
  end if;

  if to_regclass('public.lesson_recordings') is not null then
    execute 'drop policy if exists lesson_recordings_parent_read on public.lesson_recordings';
    execute 'create policy lesson_recordings_parent_read on public.lesson_recordings
             for select using (public.is_parent())';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 4. Attendance for one child (never exposes other students' entries)
-- ---------------------------------------------------------------------
create or replace function public.parent_child_attendance(p_student uuid)
returns table (log_date date, course text, status text)
language sql stable security definer set search_path = public as $$
  select al.date, al.course, r.value ->> 'status'
  from public.attendance_log al
  cross join lateral jsonb_array_elements(al.records) as r(value)
  where public.is_parent_of(p_student)
    and r.value ->> 'studentId' = p_student::text
  order by al.date desc, al.course;
$$;

revoke all on function public.parent_child_attendance(uuid) from public;
grant execute on function public.parent_child_attendance(uuid) to authenticated;
