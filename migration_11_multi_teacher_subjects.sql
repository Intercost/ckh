-- Allow multiple teacher sections per vacancy and balance full-time students
-- across those sections. Run after both migration 10 SQL files.

drop index if exists public.courses_vacancy_id;
drop index if exists public.courses_vacancy_teacher;
create unique index courses_vacancy_teacher
  on public.courses (vacancy_id, teacher_id)
  where vacancy_id is not null and teacher_id is not null;

alter table public.gradebook
  add column if not exists course_id uuid references public.courses (id) on delete set null;
alter table public.attendance_log
  add column if not exists course_id uuid references public.courses (id) on delete set null;
alter table public.lesson_plans
  add column if not exists course_id uuid references public.courses (id) on delete set null;
alter table public.quizzes
  add column if not exists course_id uuid references public.courses (id) on delete set null;
alter table public.question_bank
  add column if not exists course_id uuid references public.courses (id) on delete set null;
alter table public.announcements
  add column if not exists course_id uuid references public.courses (id) on delete set null;

create or replace function public.rebalance_vacancy_enrollments(p_vacancy_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student record;
  v_course_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext(p_vacancy_id::text));

  delete from course_enrollments e
  using courses c, profiles p
  where e.course_id = c.id
    and e.student_id = p.id
    and e.source = 'auto'
    and c.vacancy_id = p_vacancy_id
    and p.role = 'student';

  for v_student in
    select p.id, p.curriculum, p.grade
    from profiles p
    where p.role = 'student'
      and lower(p.learning_type) = 'full-time'
      and exists (
        select 1
        from admissions a
        where a.student_id = p.id
          and a.status = 'approved'
          and (a.student_id, a.submitted_at, a.id) = (
            select latest.student_id, latest.submitted_at, latest.id
            from admissions latest
            where latest.student_id = p.id
            order by latest.submitted_at desc, latest.id desc
            limit 1
          )
      )
      and exists (
        select 1
        from courses c
        where c.vacancy_id = p_vacancy_id
          and c.teacher_id is not null
          and public.learning_labels_match(c.curriculum, p.curriculum)
          and public.course_grade_matches(c.grade, p.grade)
      )
      and not exists (
        select 1
        from course_enrollments manual_enrollment
        join courses manual_course on manual_course.id = manual_enrollment.course_id
        where manual_enrollment.student_id = p.id
          and manual_enrollment.source = 'manual'
          and manual_course.vacancy_id = p_vacancy_id
      )
    order by p.id
  loop
    v_course_id := null;
    select c.id into v_course_id
    from courses c
    left join lateral (
      select count(*) as assigned_count
      from course_enrollments e
      where e.course_id = c.id
    ) section_size on true
    where c.vacancy_id = p_vacancy_id
      and c.teacher_id is not null
      and public.learning_labels_match(c.curriculum, v_student.curriculum)
      and public.course_grade_matches(c.grade, v_student.grade)
      and not exists (
        select 1
        from timetable proposed
        join timetable existing
          on existing.academic_year_start = proposed.academic_year_start
         and existing.semester = proposed.semester
         and existing.day = proposed.day
         and existing.start_time = proposed.start_time
        join course_enrollments enrolled
          on enrolled.course_id = existing.course_id
         and enrolled.student_id = v_student.id
        where proposed.course_id = c.id
          and existing.course_id <> c.id
      )
    order by section_size.assigned_count, c.created_at, c.id
    limit 1;

    if v_course_id is null then
      raise exception 'No conflict-free teacher section is available for student % in this subject.',
        v_student.id;
    end if;

    insert into course_enrollments (student_id, course_id, source)
    values (v_student.id, v_course_id, 'auto')
    on conflict (student_id, course_id) do nothing;
  end loop;
end;
$$;

revoke all on function public.rebalance_vacancy_enrollments(uuid) from public, anon, authenticated;

create or replace function public.sync_student_enrollments(p_student_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student profiles%rowtype;
  v_eligible boolean;
  v_course record;
  v_vacancy record;
begin
  select * into v_student
  from profiles
  where id = p_student_id and role = 'student';
  if not found then
    return;
  end if;

  v_eligible := lower(coalesce(v_student.learning_type, '')) = 'full-time'
    and exists (
      select 1
      from admissions a
      where a.student_id = v_student.id
        and a.status = 'approved'
        and (a.submitted_at, a.id) = (
          select latest.submitted_at, latest.id
          from admissions latest
          where latest.student_id = v_student.id
          order by latest.submitted_at desc, latest.id desc
          limit 1
        )
    );

  delete from course_enrollments e
  using courses c
  where e.student_id = v_student.id
    and e.source = 'auto'
    and c.id = e.course_id
    and (
      not v_eligible
      or c.vacancy_id is not null
      or not (
        public.learning_labels_match(v_student.curriculum, c.curriculum)
        and public.course_grade_matches(c.grade, v_student.grade)
      )
    );

  if not v_eligible then
    return;
  end if;

  for v_course in
    select c.id
    from courses c
    where c.vacancy_id is null
      and public.learning_labels_match(v_student.curriculum, c.curriculum)
      and public.course_grade_matches(c.grade, v_student.grade)
  loop
    begin
      insert into course_enrollments (student_id, course_id, source)
      values (v_student.id, v_course.id, 'auto')
      on conflict (student_id, course_id) do nothing;
    exception when others then
      raise warning 'Could not auto-enrol student % in course %: %',
        v_student.id, v_course.id, sqlerrm;
    end;
  end loop;

  for v_vacancy in
    select distinct c.vacancy_id
    from courses c
    where c.vacancy_id is not null
      and public.learning_labels_match(v_student.curriculum, c.curriculum)
      and public.course_grade_matches(c.grade, v_student.grade)
  loop
    perform public.rebalance_vacancy_enrollments(v_vacancy.vacancy_id);
  end loop;
end;
$$;

revoke all on function public.sync_student_enrollments(uuid) from public, anon, authenticated;

create or replace function public.sync_course_enrollments()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student record;
begin
  if new.vacancy_id is not null then
    perform public.rebalance_vacancy_enrollments(new.vacancy_id);
    return new;
  end if;

  delete from course_enrollments e
  using profiles p
  where e.course_id = new.id
    and e.source = 'auto'
    and p.id = e.student_id
    and not (
      lower(p.learning_type) = 'full-time'
      and public.learning_labels_match(p.curriculum, new.curriculum)
      and public.course_grade_matches(new.grade, p.grade)
    );

  for v_student in
    select p.id
    from profiles p
    where p.role = 'student'
      and lower(p.learning_type) = 'full-time'
      and public.learning_labels_match(p.curriculum, new.curriculum)
      and public.course_grade_matches(new.grade, p.grade)
      and exists (
        select 1
        from admissions a
        where a.student_id = p.id
          and a.status = 'approved'
          and (a.submitted_at, a.id) = (
            select latest.submitted_at, latest.id
            from admissions latest
            where latest.student_id = p.id
            order by latest.submitted_at desc, latest.id desc
            limit 1
          )
      )
  loop
    begin
      insert into course_enrollments (student_id, course_id, source)
      values (v_student.id, new.id, 'auto')
      on conflict (student_id, course_id) do nothing;
    exception when others then
      raise warning 'Could not auto-enrol student % in course %: %',
        v_student.id, new.id, sqlerrm;
    end;
  end loop;
  return new;
end;
$$;

create or replace function public.sync_admission_course_access()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'approved' and new.student_id is not null then
    update profiles
    set grade = new.level,
        curriculum = new.curriculum,
        learning_type = new.learning_type
    where id = new.student_id;

    perform public.sync_student_enrollments(new.student_id);
  end if;
  return new;
end;
$$;

create or replace function public.allocate_teacher_vacancy(
  p_teacher_id uuid,
  p_vacancy_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_teacher profiles%rowtype;
  v_vacancy cert_courses%rowtype;
  v_course courses%rowtype;
  v_slot_id uuid;
  v_year integer;
  v_semester text;
  v_day text;
  v_hour integer;
  v_start_time time;
begin
  if auth.uid() is not null and not is_admin() then
    raise exception 'Only an admin can allocate teachers to vacancies.';
  end if;

  select * into v_teacher from profiles where id = p_teacher_id and role = 'teacher';
  if not found then
    raise exception 'The selected teacher account was not found.';
  end if;

  select * into v_vacancy from cert_courses where id = p_vacancy_id;
  if not found then
    raise exception 'The teacher application is not linked to an available vacancy.';
  end if;
  if nullif(trim(coalesce(v_vacancy.curriculum, '')), '') is null then
    raise exception 'Add a curriculum to this vacancy before approving a teacher.';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_vacancy_id::text));

  v_year := public.current_semester_year_start();
  v_semester := public.current_semester_name();
  if v_semester = 'summer' then
    v_year := v_year + 1;
    v_semester := 'fall';
  end if;

  select * into v_course
  from courses
  where vacancy_id = p_vacancy_id
    and teacher_id = p_teacher_id
  limit 1
  for update;

  if not found then
    select * into v_course
    from courses
    where vacancy_id is null
      and teacher_id = p_teacher_id
      and lower(trim(name)) = lower(trim(v_vacancy.name))
      and public.learning_labels_match(curriculum, v_vacancy.curriculum)
      and nullif(trim(coalesce(grade, '')), '') is null
    order by created_at, id
    limit 1
    for update;

    if found then
      update courses
      set vacancy_id = p_vacancy_id,
          name = v_vacancy.name,
          teacher = v_teacher.name,
          teacher_id = p_teacher_id,
          curriculum = v_vacancy.curriculum,
          grade = null
      where id = v_course.id
      returning * into v_course;
    else
      insert into courses (name, teacher, teacher_id, vacancy_id, curriculum, grade, room)
      values (v_vacancy.name, v_teacher.name, p_teacher_id, p_vacancy_id, v_vacancy.curriculum, null, null)
      returning * into v_course;
    end if;
  else
    update courses
    set name = v_vacancy.name,
        teacher = v_teacher.name,
        curriculum = v_vacancy.curriculum,
        grade = null
    where id = v_course.id
    returning * into v_course;
  end if;

  select id into v_slot_id
  from timetable
  where course_id = v_course.id
    and academic_year_start = v_year
    and semester = v_semester
  order by day, start_time
  limit 1;
  if v_slot_id is not null then
    return jsonb_build_object(
      'course_id', v_course.id,
      'timetable_id', v_slot_id,
      'academic_year_start', v_year,
      'semester', v_semester
    );
  end if;

  for v_day in
    select unnest(array['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'])
  loop
    for v_hour in 9..16
    loop
      v_start_time := make_time(v_hour, 0, 0);
      begin
        insert into timetable (
          day, time, course, room, academic_year_start, semester,
          course_id, teacher_id, start_time, duration_minutes
        )
        values (
          v_day,
          to_char(v_start_time, 'HH12:MI AM') || ' - ' || to_char(v_start_time + interval '1 hour', 'HH12:MI AM'),
          v_course.name,
          v_course.room,
          v_year,
          v_semester,
          v_course.id,
          p_teacher_id,
          v_start_time,
          60
        )
        returning id into v_slot_id;

        return jsonb_build_object(
          'course_id', v_course.id,
          'timetable_id', v_slot_id,
          'academic_year_start', v_year,
          'semester', v_semester
        );
      exception
        when raise_exception or unique_violation then
          v_slot_id := null;
      end;
    end loop;
  end loop;

  raise exception 'No conflict-free weekday slot is available for this teacher and student group.';
end;
$$;

revoke all on function public.allocate_teacher_vacancy(uuid, uuid) from public, anon;
grant execute on function public.allocate_teacher_vacancy(uuid, uuid) to authenticated;

do $$
declare
  vacancy record;
begin
  for vacancy in
    select distinct vacancy_id
    from courses
    where vacancy_id is not null
  loop
    perform public.rebalance_vacancy_enrollments(vacancy.vacancy_id);
  end loop;
end;
$$;
