-- Free 30-minute demo lesson for tuition students (December 2026).
--
-- Every tuition student gets ONE free first lesson, a 30-minute demo. It is the first lesson the
-- teacher marks them present for: it does not use up a prepaid lesson. After that, lessons are
-- paid for in packs of five (migration_27) and used one by one as before.
--
-- Also in this migration:
--   * a tuition student who has not had the demo yet is "unlocked" (student_portal_unlocked), so
--     they can open the timetable and book a slot before paying anything;
--   * teacher_attendance_roster() also says whether a student is still due their free demo;
--   * if the teacher changes the demo lesson back to absent, the demo is given back.
--
-- Run after migration_15, migration_23 and migration_27. Safe to run more than once.

-- ---------------------------------------------------------------------
-- 1. One row per student who has used the demo
-- ---------------------------------------------------------------------
create table if not exists public.tuition_demo_lessons (
  student_id        uuid primary key references public.profiles(id) on delete cascade,
  attendance_log_id uuid references public.attendance_log(id) on delete cascade,
  created_at        timestamptz not null default now()
);

alter table public.tuition_demo_lessons enable row level security;
drop policy if exists tuition_demo_admin_all on public.tuition_demo_lessons;
drop policy if exists tuition_demo_student_read on public.tuition_demo_lessons;
drop policy if exists tuition_demo_parent_read on public.tuition_demo_lessons;
create policy tuition_demo_admin_all on public.tuition_demo_lessons
  for all using (public.is_admin()) with check (public.is_admin());
create policy tuition_demo_student_read on public.tuition_demo_lessons
  for select using (student_id = auth.uid());
create policy tuition_demo_parent_read on public.tuition_demo_lessons
  for select using (public.is_parent_of(student_id));
revoke all on public.tuition_demo_lessons from anon;
grant select on public.tuition_demo_lessons to authenticated;
-- Only the security-definer attendance function writes demo rows.
revoke insert, update, delete on public.tuition_demo_lessons from authenticated;

-- ---------------------------------------------------------------------
-- 2. Attendance: the first present lesson is the free demo, then prepaid lessons are used
-- ---------------------------------------------------------------------
create or replace function public.apply_tuition_lesson_attendance(
  p_attendance_log_id uuid, p_student_id uuid, p_present boolean
) returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_course_id uuid;
  v_attendance_date date;
  v_term_year integer;
  v_term text;
  v_package_id uuid;
  v_deleted_package uuid;
  v_demo_student uuid;
begin
  select al.course_id, al.date into v_course_id, v_attendance_date
  from public.attendance_log al
  where al.id = p_attendance_log_id
    and exists (
      select 1 from jsonb_array_elements(al.records) rec
      where rec->>'studentId' = p_student_id::text
        and rec->>'status' = case when p_present then 'present' else 'absent' end
    );
  if not found then raise exception 'Attendance record does not match the saved student status.'; end if;
  if not exists (select 1 from public.profiles p where p.id = p_student_id and p.role = 'student' and lower(coalesce(p.learning_type,'')) = 'tuition') then
    raise exception 'Lesson credits can only be used for tuition students.';
  end if;
  if not public.is_admin() and not exists (
    select 1 from public.courses c where c.id = v_course_id and c.teacher_id = auth.uid()
  ) then raise exception 'Only the assigned teacher or an admin can record tuition attendance.'; end if;
  v_term_year := case when extract(month from v_attendance_date) >= 9 then extract(year from v_attendance_date)::integer
                      else extract(year from v_attendance_date)::integer - 1 end;
  v_term := case when extract(month from v_attendance_date) in (1,9,10,11,12) then 'fall' else 'spring' end;

  if p_present then
    -- Already counted for this register (re-saving the same attendance): nothing more to do.
    if exists (select 1 from public.tuition_lesson_uses u where u.student_id = p_student_id and u.attendance_log_id = p_attendance_log_id) then return true; end if;
    if exists (select 1 from public.tuition_demo_lessons d where d.student_id = p_student_id and d.attendance_log_id = p_attendance_log_id) then return true; end if;

    -- The student's first lesson is the free 30-minute demo: no prepaid lesson is used.
    insert into public.tuition_demo_lessons (student_id, attendance_log_id)
    values (p_student_id, p_attendance_log_id)
    on conflict (student_id) do nothing;
    if found then return true; end if;

    select p.id into v_package_id
    from public.tuition_lesson_packages p
    where p.student_id = p_student_id and p.status = 'paid' and p.lessons_remaining > 0
      and p.academic_year_start = v_term_year
      and p.semester = v_term
    order by p.created_at, p.id
    limit 1 for update skip locked;
    if v_package_id is null then return false; end if;
    insert into public.tuition_lesson_uses(package_id, student_id, attendance_log_id)
    values (v_package_id, p_student_id, p_attendance_log_id)
    on conflict (student_id, attendance_log_id) do nothing;
    if found then
      update public.tuition_lesson_packages set lessons_remaining = lessons_remaining - 1 where id = v_package_id;
    end if;
    return true;
  end if;

  -- Marked absent: give the demo back if this register was the demo, otherwise give the lesson back.
  delete from public.tuition_demo_lessons
  where student_id = p_student_id and attendance_log_id = p_attendance_log_id
  returning student_id into v_demo_student;
  if v_demo_student is not null then return true; end if;

  delete from public.tuition_lesson_uses
  where student_id = p_student_id and attendance_log_id = p_attendance_log_id
  returning package_id into v_deleted_package;
  if v_deleted_package is not null then
    update public.tuition_lesson_packages
    set lessons_remaining = least(lessons_purchased, lessons_remaining + 1)
    where id = v_deleted_package;
  end if;
  return true;
end;
$$;
revoke all on function public.apply_tuition_lesson_attendance(uuid,uuid,boolean) from public, anon;
grant execute on function public.apply_tuition_lesson_attendance(uuid,uuid,boolean) to authenticated;

-- ---------------------------------------------------------------------
-- 3. Unlock: a tuition student is also unlocked until they have had their free demo
-- ---------------------------------------------------------------------
create or replace function public.student_portal_unlocked()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    exists (
      select 1 from profiles p
      where p.id = auth.uid() and p.role in ('teacher', 'admin')
    )
    or exists (
      select 1
      from profiles p
      join admissions a
        on a.student_id = p.id or lower(a.email) = lower(p.email)
      join semester_fee_payments fp on fp.student_id = p.id
      where p.id = auth.uid()
        and p.role = 'student'
        and a.status = 'approved'
        and fp.academic_year_start = public.current_semester_year_start()
        and fp.semester = public.current_semester_fee_name()
        and fp.status = 'paid'
        and not exists (
          select 1 from admissions newer
          where (newer.student_id = p.id or lower(newer.email) = lower(p.email))
            and (newer.submitted_at, newer.id) > (a.submitted_at, a.id)
        )
    )
    or exists (
      select 1
      from profiles p
      join admissions a
        on a.student_id = p.id or lower(a.email) = lower(p.email)
      join tuition_lesson_packages tp on tp.student_id = p.id
      where p.id = auth.uid()
        and p.role = 'student'
        and lower(coalesce(p.learning_type, '')) = 'tuition'
        and a.status = 'approved'
        and tp.status = 'paid'
        and tp.lessons_remaining > 0
        and tp.academic_year_start = public.current_semester_year_start()
        and tp.semester = public.current_semester_fee_name()
        and not exists (
          select 1 from admissions newer
          where (newer.student_id = p.id or lower(newer.email) = lower(p.email))
            and (newer.submitted_at, newer.id) > (a.submitted_at, a.id)
        )
    )
    or exists (
      select 1
      from profiles p
      join admissions a
        on a.student_id = p.id or lower(a.email) = lower(p.email)
      where p.id = auth.uid()
        and p.role = 'student'
        and lower(coalesce(p.learning_type, '')) = 'tuition'
        and a.status = 'approved'
        and not exists (select 1 from tuition_demo_lessons d where d.student_id = p.id)
        and not exists (
          select 1 from admissions newer
          where (newer.student_id = p.id or lower(newer.email) = lower(p.email))
            and (newer.submitted_at, newer.id) > (a.submitted_at, a.id)
        )
    )
  );
$$;

-- ---------------------------------------------------------------------
-- 4. The teacher's register also says who is still due their free demo
-- ---------------------------------------------------------------------
drop function if exists public.teacher_attendance_roster(uuid, date);
create or replace function public.teacher_attendance_roster(p_course uuid, p_date date)
returns table (student_id uuid, name text, learning_type text, demo_available boolean)
language plpgsql stable security definer set search_path = public as $$
declare
  v_year integer;
  v_sem text;
  v_dow integer;
begin
  if auth.uid() is null or not (
    public.is_admin()
    or exists (select 1 from public.courses c where c.id = p_course and c.teacher_id = auth.uid())
  ) then
    raise exception 'You can only open the register for your own classes.';
  end if;

  v_year := case when extract(month from p_date) >= 9 then extract(year from p_date)::integer
                 else extract(year from p_date)::integer - 1 end;
  v_sem := case when extract(month from p_date) in (1, 9, 10, 11, 12) then 'fall'
                when extract(month from p_date) in (7, 8) then 'summer'
                else 'spring' end;
  v_dow := extract(isodow from p_date)::integer;

  return query
    select p.id, p.name::text, p.learning_type::text,
           (lower(coalesce(p.learning_type::text, '')) = 'tuition'
             and not exists (select 1 from public.tuition_demo_lessons d where d.student_id = p.id))
    from public.profiles p
    where p.role = 'student'
      and (
        exists (select 1 from public.course_enrollments e where e.course_id = p_course and e.student_id = p.id)
        or exists (
          select 1 from public.tuition_bookings b
          where b.course_id = p_course and b.student_id = p.id and b.status = 'booked'
            and b.academic_year_start = v_year and b.semester = v_sem
            and b.day_of_week = v_dow
            and (b.created_at at time zone 'Africa/Nairobi')::date <= p_date
        )
      )
    order by p.name;
end;
$$;
revoke all on function public.teacher_attendance_roster(uuid, date) from public, anon;
grant execute on function public.teacher_attendance_roster(uuid, date) to authenticated;

-- Check: how many tuition students have used their free demo so far.
select count(*) as demos_used from public.tuition_demo_lessons;