-- Prepaid five-lesson tuition packages and attendance-based credit tracking.
-- Run after migration_11_multi_teacher_subjects.sql and migration_14_curriculum_term_fees.sql.
create table if not exists public.tuition_lesson_packages (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.profiles(id) on delete cascade,
  academic_year_start integer not null check (academic_year_start >= 2020),
  semester text not null check (semester in ('fall','spring')) ,
  amount numeric not null check (amount >= 0),
  lessons_purchased integer not null default 5 check (lessons_purchased = 5),
  lessons_remaining integer not null default 5 check (lessons_remaining between 0 and lessons_purchased),
  status text not null default 'paid' check (status in ('paid','void')),
  paid_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table if not exists public.tuition_lesson_uses (
  id uuid primary key default gen_random_uuid(),
  package_id uuid not null references public.tuition_lesson_packages(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  attendance_log_id uuid not null references public.attendance_log(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (student_id, attendance_log_id)
);

alter table public.tuition_lesson_packages enable row level security;
alter table public.tuition_lesson_uses enable row level security;
drop policy if exists tuition_packages_admin_all on public.tuition_lesson_packages;
drop policy if exists tuition_packages_student_read on public.tuition_lesson_packages;
create policy tuition_packages_admin_all on public.tuition_lesson_packages
  for all using (public.is_admin()) with check (public.is_admin());
create policy tuition_packages_student_read on public.tuition_lesson_packages
  for select using (student_id = auth.uid());
-- Lesson-use rows are private transaction data; only the security-definer attendance function may touch them.
revoke all on public.tuition_lesson_uses from anon, authenticated;
revoke all on public.tuition_lesson_packages from anon;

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
    if exists (select 1 from public.tuition_lesson_uses u where u.student_id = p_student_id and u.attendance_log_id = p_attendance_log_id) then return true; end if;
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
