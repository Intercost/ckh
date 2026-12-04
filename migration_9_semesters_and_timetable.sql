-- Semester fees, teacher-linked courses, the master timetable, and tuition
-- bookings. Run after schema.sql and migrations 4-8.

alter table profiles
  add column if not exists learning_type text not null default 'Full-Time';
alter table admissions
  add column if not exists learning_type text not null default 'Full-Time';
alter table courses
  add column if not exists teacher_id uuid references profiles (id) on delete set null,
  add column if not exists vacancy_id uuid references cert_courses (id) on delete set null;

update admissions
set learning_type = case
  when notes ilike '%Tuition application%' then 'Tuition'
  else 'Full-Time'
end
where learning_type = 'Full-Time';

update profiles p
set learning_type = a.learning_type
from admissions a
where a.student_id = p.id
  and a.status = 'approved'
  and a.submitted_at = (
    select max(newer.submitted_at)
    from admissions newer
    where newer.student_id = p.id
  );

update courses c
set teacher_id = p.id
from profiles p
where c.teacher_id is null
  and c.teacher is not null
  and lower(trim(c.teacher)) = lower(trim(p.name))
  and p.role = 'teacher';

create table if not exists semester_fee_payments (
  id                  uuid primary key default gen_random_uuid(),
  student_id          uuid not null references profiles (id) on delete cascade,
  academic_year_start integer not null check (academic_year_start >= 2020),
  semester            text not null check (semester in ('fall', 'spring')),
  amount              numeric not null default 0 check (amount >= 0),
  status              fee_status not null default 'pending',
  paid_at             timestamptz,
  updated_at          timestamptz not null default now(),
  unique (student_id, academic_year_start, semester)
);

alter table timetable
  add column if not exists academic_year_start integer,
  add column if not exists semester text,
  add column if not exists course_id uuid references courses (id) on delete cascade,
  add column if not exists teacher_id uuid references profiles (id) on delete set null,
  add column if not exists start_time time,
  add column if not exists duration_minutes integer not null default 60;

create table if not exists course_enrollments (
  id          uuid primary key default gen_random_uuid(),
  student_id  uuid not null references profiles (id) on delete cascade,
  course_id   uuid not null references courses (id) on delete cascade,
  created_at  timestamptz not null default now(),
  unique (student_id, course_id)
);

create or replace function public.validate_course_enrollment_schedule()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  slot record;
begin
  for slot in
    select t.academic_year_start, t.semester, t.day, t.start_time
    from timetable t
    where t.course_id = new.course_id and t.start_time is not null
  loop
    perform pg_advisory_xact_lock(hashtext(
      slot.academic_year_start::text || slot.semester
        || array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday'], slot.day)::text
        || slot.start_time::text
    ));
    if exists (
      select 1
      from course_enrollments e
      join timetable t on t.course_id = e.course_id
      where e.student_id = new.student_id
        and e.course_id <> new.course_id
        and t.academic_year_start = slot.academic_year_start
        and t.semester = slot.semester
        and t.day = slot.day
        and t.start_time = slot.start_time
    ) then
      raise exception 'This student already has an enrolled class at the selected class time.';
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists trg_validate_course_enrollment_schedule on course_enrollments;
create trigger trg_validate_course_enrollment_schedule
  before insert or update on course_enrollments
  for each row execute procedure public.validate_course_enrollment_schedule();

create table if not exists teacher_availability (
  id                  uuid primary key default gen_random_uuid(),
  teacher_id          uuid not null references profiles (id) on delete cascade,
  academic_year_start integer not null check (academic_year_start >= 2020),
  semester            text not null check (semester in ('fall', 'spring', 'summer')),
  day_of_week         integer not null check (day_of_week between 1 and 7),
  start_time          time not null,
  created_at          timestamptz not null default now(),
  unique (teacher_id, academic_year_start, semester, day_of_week, start_time),
  check (start_time >= time '09:00' and start_time <= time '16:00')
);

create table if not exists tuition_bookings (
  id                  uuid primary key default gen_random_uuid(),
  student_id          uuid not null references profiles (id) on delete cascade,
  teacher_id          uuid not null references profiles (id) on delete cascade,
  course_id           uuid not null references courses (id) on delete cascade,
  academic_year_start integer not null check (academic_year_start >= 2020),
  semester            text not null check (semester in ('fall', 'spring', 'summer')),
  day_of_week         integer not null check (day_of_week between 1 and 7),
  start_time          time not null,
  status              text not null default 'booked' check (status in ('booked', 'cancelled')),
  created_at          timestamptz not null default now(),
  check (start_time >= time '09:00' and start_time <= time '16:00')
);

create unique index if not exists tuition_bookings_teacher_slot
  on tuition_bookings (teacher_id, academic_year_start, semester, day_of_week, start_time)
  where status = 'booked';
create unique index if not exists tuition_bookings_student_slot
  on tuition_bookings (student_id, academic_year_start, semester, day_of_week, start_time)
  where status = 'booked';
create unique index if not exists timetable_teacher_slot
  on timetable (teacher_id, academic_year_start, semester, day, start_time)
  where teacher_id is not null and start_time is not null;
create unique index if not exists timetable_course_slot
  on timetable (course_id, academic_year_start, semester, day, start_time)
  where course_id is not null and start_time is not null;
drop index if exists courses_vacancy_teacher;
create unique index if not exists courses_vacancy_id
  on courses (vacancy_id)
  where vacancy_id is not null;

create index if not exists course_enrollments_student on course_enrollments (student_id);
create index if not exists timetable_teacher_term on timetable (teacher_id, academic_year_start, semester);
create index if not exists tuition_bookings_student_term on tuition_bookings (student_id, academic_year_start, semester);
create index if not exists teacher_availability_term on teacher_availability (teacher_id, academic_year_start, semester);

create or replace function public.learning_labels_match(left_label text, right_label text)
returns boolean
language sql
immutable
as $$
  with labels as (
    select
      regexp_replace(
        regexp_replace(lower(coalesce(left_label, '')), '(^|[^a-z0-9])(year|grade|class|level)([^a-z0-9]|$)', ' ', 'gi'),
        '[^a-z0-9]', '', 'g'
      ) as left_value,
      regexp_replace(
        regexp_replace(lower(coalesce(right_label, '')), '(^|[^a-z0-9])(year|grade|class|level)([^a-z0-9]|$)', ' ', 'gi'),
        '[^a-z0-9]', '', 'g'
      ) as right_value
  )
  select left_value <> '' and right_value <> ''
    and (
      left_value = right_value
      or (
        left_value !~ '[0-9]'
        and right_value !~ '[0-9]'
        and (position(left_value in right_value) > 0 or position(right_value in left_value) > 0)
      )
    )
  from labels;
$$;

create or replace function public.course_grade_matches(course_grade text, student_grade text)
returns boolean
language sql
immutable
as $$
  select nullif(trim(coalesce(course_grade, '')), '') is null
    or public.learning_labels_match(course_grade, student_grade);
$$;

alter table semester_fee_payments enable row level security;
alter table course_enrollments enable row level security;
alter table teacher_availability enable row level security;
alter table tuition_bookings enable row level security;

drop policy if exists "semester_fees_admin_all" on semester_fee_payments;
drop policy if exists "semester_fees_student_read" on semester_fee_payments;
create policy "semester_fees_admin_all" on semester_fee_payments
  for all using (is_admin()) with check (is_admin());
create policy "semester_fees_student_read" on semester_fee_payments
  for select using (student_id = auth.uid());

drop policy if exists "course_enrollments_read" on course_enrollments;
drop policy if exists "course_enrollments_admin_write" on course_enrollments;
create policy "course_enrollments_read" on course_enrollments
  for select using (
    is_admin()
    or (student_id = auth.uid() and student_portal_unlocked())
    or exists (
      select 1 from courses c
      where c.id = course_enrollments.course_id
        and c.teacher_id = auth.uid()
    )
  );
create policy "course_enrollments_admin_write" on course_enrollments
  for all using (is_admin()) with check (is_admin());

drop policy if exists "teacher_availability_read" on teacher_availability;
drop policy if exists "teacher_availability_write" on teacher_availability;
create policy "teacher_availability_read" on teacher_availability
  for select using (is_staff() or student_portal_unlocked());
create policy "teacher_availability_write" on teacher_availability
  for all using (is_admin() or teacher_id = auth.uid())
  with check (is_admin() or (teacher_id = auth.uid() and is_teacher()));

drop policy if exists "tuition_bookings_read" on tuition_bookings;
drop policy if exists "tuition_bookings_student_insert" on tuition_bookings;
drop policy if exists "tuition_bookings_student_cancel" on tuition_bookings;
drop policy if exists "tuition_bookings_admin_all" on tuition_bookings;
create policy "tuition_bookings_read" on tuition_bookings
  for select using (
    is_admin()
    or teacher_id = auth.uid()
    or student_id = auth.uid()
  );
create policy "tuition_bookings_student_insert" on tuition_bookings
  for insert with check (student_id = auth.uid() and student_portal_unlocked());
create policy "tuition_bookings_student_cancel" on tuition_bookings
  for update using (student_id = auth.uid() and status = 'booked')
  with check (student_id = auth.uid() and status = 'cancelled');
create policy "tuition_bookings_admin_all" on tuition_bookings
  for all using (is_admin()) with check (is_admin());

create or replace function public.get_student_booked_tuition_slots(
  p_academic_year_start integer,
  p_semester text
)
returns table (
  teacher_id uuid,
  academic_year_start integer,
  semester text,
  day_of_week integer,
  start_time time
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.student_portal_unlocked()
     or not exists (
       select 1 from profiles p
       where p.id = auth.uid()
         and p.role = 'student'
         and lower(p.learning_type) = 'tuition'
     ) then
    raise exception 'Only enrolled tuition students can view booking availability.';
  end if;
  if p_academic_year_start <> public.current_semester_year_start()
     or p_semester <> public.current_semester_name() then
    raise exception 'Availability is available for the current semester only.';
  end if;

  return query
  select b.teacher_id, b.academic_year_start, b.semester, b.day_of_week, b.start_time
  from tuition_bookings b
  where b.academic_year_start = p_academic_year_start
    and b.semester = p_semester
    and b.status = 'booked'
    and exists (
      select 1
      from courses c
      join profiles p on p.id = auth.uid()
      where c.teacher_id = b.teacher_id
        and public.learning_labels_match(c.curriculum, p.curriculum)
        and public.course_grade_matches(c.grade, p.grade)
    );
end;
$$;

revoke all on function public.get_student_booked_tuition_slots(integer, text) from public, anon;
grant execute on function public.get_student_booked_tuition_slots(integer, text) to authenticated;

create or replace function public.current_semester_year_start()
returns integer
language sql
stable
as $$
  select case
    when extract(month from (now() at time zone 'Africa/Nairobi')::date)::integer >= 9
      then extract(year from (now() at time zone 'Africa/Nairobi')::date)::integer
    else extract(year from (now() at time zone 'Africa/Nairobi')::date)::integer - 1
  end;
$$;

create or replace function public.current_semester_name()
returns text
language sql
stable
as $$
  select case
    when extract(month from (now() at time zone 'Africa/Nairobi')::date)::integer in (1, 9, 10, 11, 12)
      then 'fall'
    when extract(month from (now() at time zone 'Africa/Nairobi')::date)::integer in (7, 8)
      then 'summer'
    else 'spring'
  end;
$$;

create or replace function public.current_semester_fee_name()
returns text
language sql
stable
as $$
  select case when public.current_semester_name() = 'summer' then 'spring'
    else public.current_semester_name()
  end;
$$;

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
  );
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

    if lower(new.learning_type) = 'full-time' then
      insert into course_enrollments (student_id, course_id)
      select new.student_id, c.id
      from courses c
      join profiles p on p.id = new.student_id
      where p.role = 'student'
        and public.learning_labels_match(c.curriculum, new.curriculum)
        and public.course_grade_matches(c.grade, new.level)
      on conflict (student_id, course_id) do nothing;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_admission_course_access on admissions;
create trigger trg_admission_course_access
  after insert or update of status on admissions
  for each row execute procedure public.sync_admission_course_access();

create or replace function public.sync_course_enrollments()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from course_enrollments e
  using profiles p
  where e.course_id = new.id
    and p.id = e.student_id
    and not (
      lower(p.learning_type) = 'full-time'
      and public.learning_labels_match(p.curriculum, new.curriculum)
      and public.course_grade_matches(new.grade, p.grade)
    );

  insert into course_enrollments (student_id, course_id)
  select p.id, new.id
  from profiles p
  where p.role = 'student'
    and lower(p.learning_type) = 'full-time'
    and public.learning_labels_match(p.curriculum, new.curriculum)
    and public.course_grade_matches(new.grade, p.grade)
    and exists (
      select 1 from admissions a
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
  on conflict (student_id, course_id) do nothing;
  return new;
end;
$$;

drop trigger if exists trg_course_enrollment_sync on courses;
create trigger trg_course_enrollment_sync
  after insert or update of curriculum, grade on courses
  for each row execute procedure public.sync_course_enrollments();

insert into course_enrollments (student_id, course_id)
select p.id, c.id
from profiles p
join courses c
  on public.learning_labels_match(p.curriculum, c.curriculum)
 and public.course_grade_matches(c.grade, p.grade)
where p.role = 'student'
  and lower(p.learning_type) = 'full-time'
  and exists (
    select 1 from admissions a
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
on conflict (student_id, course_id) do nothing;

create or replace function public.validate_timetable_slot()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  linked_course courses%rowtype;
begin
  if new.semester not in ('fall', 'spring', 'summer')
     or new.academic_year_start is null
     or new.academic_year_start < 2020
     or new.day not in ('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday')
     or new.duration_minutes <> 60
     or new.start_time is null
     or extract(hour from new.start_time) not between 9 and 16
     or extract(minute from new.start_time) <> 0 then
    raise exception 'Choose a semester weekday slot between 9:00 AM and 4:00 PM; classes are one hour.';
  end if;

  perform pg_advisory_xact_lock(hashtext(
    new.academic_year_start::text || new.semester
      || array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday'], new.day)::text
      || new.start_time::text
  ));

  select * into linked_course from courses where id = new.course_id;
  if not found then
    raise exception 'Select a valid course.';
  end if;
  if linked_course.teacher_id is null then
    raise exception 'Assign a teacher to this course before scheduling it.';
  end if;
  new.course := linked_course.name;
  new.teacher_id := linked_course.teacher_id;
  new.room := linked_course.room;
  new.time := to_char(new.start_time, 'HH12:MI AM') || ' - ' ||
              to_char(new.start_time + interval '1 hour', 'HH12:MI AM');

  if exists (
    select 1 from timetable t
    where t.id <> coalesce(new.id, '00000000-0000-0000-0000-000000000000'::uuid)
      and t.academic_year_start = new.academic_year_start
      and t.semester = new.semester
      and t.day = new.day
      and t.start_time = new.start_time
      and (t.teacher_id = new.teacher_id or t.course_id = new.course_id)
  ) then
    raise exception 'That teacher or course already has a class at this time.';
  end if;

  if exists (
    select 1
    from course_enrollments candidate
    join course_enrollments existing on existing.student_id = candidate.student_id
    join timetable t on t.course_id = existing.course_id
    where candidate.course_id = new.course_id
      and t.academic_year_start = new.academic_year_start
      and t.semester = new.semester
      and t.day = new.day
      and t.start_time = new.start_time
      and t.id <> coalesce(new.id, '00000000-0000-0000-0000-000000000000'::uuid)
  ) then
    raise exception 'One or more enrolled students already have a class at this time.';
  end if;

  if exists (
    select 1 from tuition_bookings b
    where b.teacher_id = new.teacher_id
      and b.academic_year_start = new.academic_year_start
      and b.semester = new.semester
      and b.day_of_week = array_position(
        array['Monday','Tuesday','Wednesday','Thursday','Friday'], new.day
      )
      and b.start_time = new.start_time
      and b.status = 'booked'
  ) then
    raise exception 'The teacher already has a tuition booking at this time.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_validate_timetable_slot on timetable;
create trigger trg_validate_timetable_slot
  before insert or update on timetable
  for each row execute procedure public.validate_timetable_slot();

create or replace function public.sync_timetable_course_teacher()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.teacher_id is distinct from old.teacher_id
     or new.name is distinct from old.name
     or new.room is distinct from old.room then
    update timetable
    set course = new.name, room = new.room, teacher_id = new.teacher_id
    where course_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_sync_timetable_course_teacher on courses;
create trigger trg_sync_timetable_course_teacher
  after update of teacher_id, name, room on courses
  for each row execute procedure public.sync_timetable_course_teacher();

create or replace function public.sync_vacancy_course_details()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.name is distinct from old.name
     or new.curriculum is distinct from old.curriculum then
    update courses
    set name = new.name, curriculum = new.curriculum
    where vacancy_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_sync_vacancy_course_details on cert_courses;
create trigger trg_sync_vacancy_course_details
  after update of name, curriculum on cert_courses
  for each row execute procedure public.sync_vacancy_course_details();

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

  perform pg_advisory_xact_lock(hashtext(p_teacher_id::text || p_vacancy_id::text));

  v_year := public.current_semester_year_start();
  v_semester := public.current_semester_name();
  if v_semester = 'summer' then
    v_year := v_year + 1;
    v_semester := 'fall';
  end if;

  select * into v_course
  from courses
  where vacancy_id = p_vacancy_id
  limit 1
  for update;

  if found then
    if v_course.teacher_id is not null and v_course.teacher_id <> p_teacher_id then
      raise exception 'This vacancy already has an assigned teacher.';
    end if;
    update courses
    set name = v_vacancy.name,
        teacher = v_teacher.name,
        teacher_id = p_teacher_id,
        curriculum = v_vacancy.curriculum,
        grade = null
    where id = v_course.id
    returning * into v_course;
  else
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

  raise exception 'No conflict-free weekday slot is available for this teacher and vacancy.';
end;
$$;

revoke all on function public.allocate_teacher_vacancy(uuid, uuid) from public, anon;
grant execute on function public.allocate_teacher_vacancy(uuid, uuid) to authenticated;

do $$
declare
  approved_teacher record;
begin
  for approved_teacher in
    select p.id as teacher_id, a.cert_course_id
    from teacher_applications a
    join profiles p on lower(p.email) = lower(a.email) and p.role = 'teacher'
    where a.status = 'approved'
      and a.cert_course_id is not null
    order by a.submitted_at, a.id
  loop
    perform public.allocate_teacher_vacancy(approved_teacher.teacher_id, approved_teacher.cert_course_id);
  end loop;
end;
$$;

create or replace function public.validate_teacher_availability()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    perform pg_advisory_xact_lock(hashtext(
      old.academic_year_start::text || old.semester || old.day_of_week::text || old.start_time::text
    ));
  end if;

  if tg_op = 'UPDATE'
     and (new.teacher_id, new.academic_year_start, new.semester, new.day_of_week, new.start_time)
       is distinct from
       (old.teacher_id, old.academic_year_start, old.semester, old.day_of_week, old.start_time)
     and exists (
       select 1 from tuition_bookings b
       where b.teacher_id = old.teacher_id
         and b.academic_year_start = old.academic_year_start
         and b.semester = old.semester
         and b.day_of_week = old.day_of_week
         and b.start_time = old.start_time
         and b.status = 'booked'
     ) then
    raise exception 'Availability cannot be moved while students have this slot booked.';
  end if;

  if new.semester not in ('fall', 'spring', 'summer')
     or extract(hour from new.start_time) not between 9 and 16
     or extract(minute from new.start_time) <> 0 then
    raise exception 'Availability must be a one-hour slot between 9:00 AM and 5:00 PM.';
  end if;
  perform pg_advisory_xact_lock(hashtext(
    new.academic_year_start::text || new.semester || new.day_of_week::text || new.start_time::text
  ));
  if exists (
    select 1 from timetable t
    where t.teacher_id = new.teacher_id
      and t.academic_year_start = new.academic_year_start
      and t.semester = new.semester
      and array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday'], t.day) = new.day_of_week
      and t.start_time = new.start_time
  ) then
    raise exception 'This time is already reserved for a scheduled class.';
  end if;
  if exists (
    select 1 from tuition_bookings b
    where b.teacher_id = new.teacher_id
      and b.academic_year_start = new.academic_year_start
      and b.semester = new.semester
      and b.day_of_week = new.day_of_week
      and b.start_time = new.start_time
      and b.status = 'booked'
  ) then
    raise exception 'This time already has a tuition booking.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_validate_teacher_availability on teacher_availability;
create trigger trg_validate_teacher_availability
  before insert or update on teacher_availability
  for each row execute procedure public.validate_teacher_availability();

create or replace function public.prevent_booked_availability_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext(
    old.academic_year_start::text || old.semester || old.day_of_week::text || old.start_time::text
  ));
  if exists (
    select 1 from tuition_bookings b
    where b.teacher_id = old.teacher_id
      and b.academic_year_start = old.academic_year_start
      and b.semester = old.semester
      and b.day_of_week = old.day_of_week
      and b.start_time = old.start_time
      and b.status = 'booked'
  ) then
    raise exception 'Availability cannot be removed while students have this slot booked.';
  end if;
  return old;
end;
$$;

drop trigger if exists trg_prevent_booked_availability_delete on teacher_availability;
create trigger trg_prevent_booked_availability_delete
  before delete on teacher_availability
  for each row execute procedure public.prevent_booked_availability_delete();

create or replace function public.validate_tuition_booking()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  linked_teacher uuid;
begin
  if new.status <> 'booked' then return new; end if;
  if new.student_id <> auth.uid() or not public.student_portal_unlocked() then
    raise exception 'Your current semester fees must be confirmed before booking.';
  end if;
  if new.academic_year_start <> public.current_semester_year_start()
     or new.semester <> public.current_semester_name() then
    raise exception 'Bookings are only available for the current semester.';
  end if;
  if extract(hour from new.start_time) not between 9 and 16
     or extract(minute from new.start_time) <> 0 then
    raise exception 'Choose a one-hour slot between 9:00 AM and 5:00 PM.';
  end if;

  perform pg_advisory_xact_lock(hashtext(
    new.academic_year_start::text || new.semester || new.day_of_week::text || new.start_time::text
  ));

  select c.teacher_id into linked_teacher
  from courses c
  join profiles p on p.id = new.student_id
  where c.id = new.course_id
    and c.teacher_id = new.teacher_id
    and p.role = 'student'
    and lower(p.learning_type) = 'tuition'
    and public.learning_labels_match(c.curriculum, p.curriculum)
    and public.course_grade_matches(c.grade, p.grade);
  if linked_teacher is null then
    raise exception 'Choose a course for your grade and curriculum that is assigned to this teacher.';
  end if;
  if not exists (
    select 1 from teacher_availability a
    where a.teacher_id = new.teacher_id
      and a.academic_year_start = new.academic_year_start
      and a.semester = new.semester
      and a.day_of_week = new.day_of_week
      and a.start_time = new.start_time
  ) then
    raise exception 'The teacher has not marked this time as available.';
  end if;
  if exists (
    select 1 from timetable t
    where t.teacher_id = new.teacher_id
      and t.academic_year_start = new.academic_year_start
      and t.semester = new.semester
      and array_position(
        array['Monday','Tuesday','Wednesday','Thursday','Friday'], t.day
      ) = new.day_of_week
      and t.start_time = new.start_time
  ) then
    raise exception 'The teacher already has a scheduled class at this time.';
  end if;
  if exists (
    select 1 from course_enrollments e
    join timetable t on t.course_id = e.course_id
    where e.student_id = new.student_id
      and t.academic_year_start = new.academic_year_start
      and t.semester = new.semester
      and array_position(
        array['Monday','Tuesday','Wednesday','Thursday','Friday'], t.day
      ) = new.day_of_week
      and t.start_time = new.start_time
  ) then
    raise exception 'You already have a full-time class at this time.';
  end if;
  if exists (
    select 1 from tuition_bookings b
    where b.student_id = new.student_id
      and b.academic_year_start = new.academic_year_start
      and b.semester = new.semester
      and b.day_of_week = new.day_of_week
      and b.start_time = new.start_time
      and b.status = 'booked'
      and b.id <> coalesce(new.id, '00000000-0000-0000-0000-000000000000'::uuid)
  ) then
    raise exception 'You already have a tuition lesson at this time.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_validate_tuition_booking on tuition_bookings;
create trigger trg_validate_tuition_booking
  before insert or update on tuition_bookings
  for each row execute procedure public.validate_tuition_booking();

-- Existing confirmed deposits count only as the Fall installment. They must
-- never silently unlock Spring when the second semester fee is outstanding.
insert into semester_fee_payments (
  student_id, academic_year_start, semester, amount, status, paid_at
)
select distinct on (a.student_id)
  a.student_id,
  public.current_semester_year_start(),
  'fall',
  coalesce(round(pf.annual_fee * pf.deposit_percent / 100), 0),
  'paid',
  coalesce(a.deposit_paid_at, now())
from admissions a
left join programme_fees pf on pf.programme_id = a.programme_id
where a.status = 'approved'
  and a.deposit_paid = true
  and a.student_id is not null
order by a.student_id, a.submitted_at desc, a.id desc
on conflict (student_id, academic_year_start, semester) do nothing;

-- Keep this migration's access rules aligned with the new semester-payment gate.
drop policy if exists "courses_read" on courses;
create policy "courses_read" on courses
  for select using (is_admin() or teacher_id = auth.uid() or student_portal_unlocked());
drop policy if exists "courses_write" on courses;
create policy "courses_write" on courses
  for insert with check (is_admin());
drop policy if exists "courses_update" on courses;
create policy "courses_update" on courses
  for update
  using (is_admin() or (is_teacher() and teacher_id = auth.uid()))
  with check (is_admin() or (is_teacher() and teacher_id = auth.uid()));
drop policy if exists "courses_delete" on courses;
create policy "courses_delete" on courses
  for delete using (is_admin());

create or replace function public.prevent_teacher_course_assignment_changes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if is_teacher() and (
    new.name is distinct from old.name
    or new.teacher is distinct from old.teacher
    or new.teacher_id is distinct from old.teacher_id
    or new.room is distinct from old.room
    or new.curriculum is distinct from old.curriculum
    or new.grade is distinct from old.grade
  ) then
    raise exception 'Only an admin can change course assignments or timetable details.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_prevent_teacher_course_assignment_changes on courses;
create trigger trg_prevent_teacher_course_assignment_changes
  before update on courses
  for each row execute procedure public.prevent_teacher_course_assignment_changes();

drop policy if exists "timetable_read" on timetable;
create policy "timetable_read" on timetable
  for select using (
    is_admin()
    or (is_teacher() and teacher_id = auth.uid())
    or (
      student_portal_unlocked()
      and exists (
        select 1 from course_enrollments e
        where e.course_id = timetable.course_id
          and e.student_id = auth.uid()
      )
    )
    or (
      student_portal_unlocked()
      and exists (
        select 1 from courses c
        join profiles p on p.id = auth.uid()
        where c.id = timetable.course_id
          and lower(p.learning_type) = 'tuition'
          and public.learning_labels_match(c.curriculum, p.curriculum)
          and public.course_grade_matches(c.grade, p.grade)
      )
    )
  );

drop policy if exists "timetable_write" on timetable;
create policy "timetable_write" on timetable
  for all using (is_admin()) with check (is_admin());

drop policy if exists "teacher_availability_read" on teacher_availability;
create policy "teacher_availability_read" on teacher_availability
  for select using (
    is_admin()
    or (is_teacher() and teacher_id = auth.uid())
    or (
      student_portal_unlocked()
      and exists (
        select 1 from courses c
        where c.teacher_id = teacher_availability.teacher_id
          and public.learning_labels_match(c.curriculum, (select curriculum from profiles where id = auth.uid()))
          and public.course_grade_matches(c.grade, (select grade from profiles where id = auth.uid()))
      )
    )
  );

drop policy if exists "teacher_availability_write" on teacher_availability;
create policy "teacher_availability_write" on teacher_availability
  for all using (is_admin() or (is_teacher() and teacher_id = auth.uid()))
  with check (is_admin() or (is_teacher() and teacher_id = auth.uid()));
