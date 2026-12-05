-- Tuition: pay per session, in five-lesson packs (CKH_Fee_Structure.pdf, December 2026).
--
-- BEFORE: tuition used the full-time annual fee, split into packs and capped per semester.
-- NOW:    a pack = 5 sessions x the per-session rate for the student's Key Stage and the type
--         of session (small group or one-on-one). No semester cap and no end-of-semester balance.
--         Lessons are still used up one by one as the teacher marks the student present.
--
-- Also in this migration:
--   * a tuition student whose portal has prepaid lessons left is "unlocked" for the database too
--     (student_portal_unlocked), so booking and the timetable work from the first paid pack;
--   * my_attendance(): a student reads their own attendance (the parent portal already had its own);
--   * teacher_attendance_roster(): the teacher's register also lists tuition students booked
--     into that class on that weekday, so their attendance can be marked and credits used.
--
-- Run after migration_15, migration_20 and migration_26. Safe to run more than once.

-- ---------------------------------------------------------------------
-- 1. Session rates (USD from the PDF; KES worked out at KES 129 = USD 1)
-- ---------------------------------------------------------------------
create table if not exists public.tuition_session_rates (
  key_stage    text not null check (key_stage in ('KS1','KS2','KS3','KS4','KS5')),
  session_type text not null check (session_type in ('group','one_on_one')),
  rate_usd     numeric not null check (rate_usd >= 0),
  kes_per_usd  numeric not null default 129 check (kes_per_usd > 0),
  rate_kes     numeric generated always as (round(rate_usd * kes_per_usd)) stored,
  updated_at   timestamptz not null default now(),
  primary key (key_stage, session_type)
);

alter table public.tuition_session_rates enable row level security;
drop policy if exists tuition_session_rates_read on public.tuition_session_rates;
drop policy if exists tuition_session_rates_admin_write on public.tuition_session_rates;
create policy tuition_session_rates_read on public.tuition_session_rates
  for select using (auth.role() = 'authenticated');
create policy tuition_session_rates_admin_write on public.tuition_session_rates
  for all using (public.is_admin()) with check (public.is_admin());

-- Overwrites these ten rates with the PDF's values (re-running resets any admin edits).
insert into public.tuition_session_rates (key_stage, session_type, rate_usd)
values
  ('KS1','group',15), ('KS2','group',20), ('KS3','group',25), ('KS4','group',30), ('KS5','group',35),
  ('KS1','one_on_one',30), ('KS2','one_on_one',35), ('KS3','one_on_one',40), ('KS4','one_on_one',45), ('KS5','one_on_one',50)
on conflict (key_stage, session_type) do update
set rate_usd = excluded.rate_usd, updated_at = now();

-- ---------------------------------------------------------------------
-- 2. Each pack remembers what it was bought at
-- ---------------------------------------------------------------------
alter table public.tuition_lesson_packages
  add column if not exists session_type text check (session_type is null or session_type in ('group','one_on_one')),
  add column if not exists rate_usd numeric;

-- ---------------------------------------------------------------------
-- 3. Confirming a pack: amount = 5 x the session rate (KES), no semester cap
-- ---------------------------------------------------------------------
drop function if exists public.record_tuition_lesson_package(uuid, integer, text);
drop function if exists public.record_tuition_lesson_package(uuid, integer, text, text);

create or replace function public.record_tuition_lesson_package(
  p_student_id uuid,
  p_academic_year_start integer,
  p_semester text,
  p_session_type text
) returns setof public.tuition_lesson_packages
language plpgsql security definer set search_path = public
as $$
declare
  v_profile public.profiles%rowtype;
  v_level text;
  v_key_stage text;
  v_match text[];
  v_year integer;
  v_rate_usd numeric;
  v_rate_kes numeric;
begin
  if not public.is_admin() then raise exception 'Only an admin can confirm tuition payments.'; end if;
  if p_semester not in ('fall','spring') then raise exception 'Choose a valid semester.'; end if;
  if p_session_type not in ('group','one_on_one') then raise exception 'Choose small group or one-on-one.'; end if;
  if ((now() at time zone 'Africa/Nairobi')::date > case when p_semester = 'fall' then make_date(p_academic_year_start + 1, 1, 31) else make_date(p_academic_year_start + 1, 6, 30) end) then
    raise exception 'This semester has ended, so lessons can no longer be prepaid for it.';
  end if;

  select * into v_profile from public.profiles where id = p_student_id for update;
  if not found or v_profile.role <> 'student' or lower(coalesce(v_profile.learning_type,'')) <> 'tuition' then
    raise exception 'Lesson packs can only be recorded for tuition students.';
  end if;

  select a.level into v_level
  from public.admissions a
  where a.student_id = p_student_id and a.status = 'approved'
  order by a.submitted_at desc limit 1;
  if not found then raise exception 'No approved tuition application was found for this student.'; end if;

  v_match := regexp_match(coalesce(v_level,''), '(?i)KS[[:space:]]*([1-5])');
  if v_match is not null then
    v_key_stage := 'KS' || v_match[1];
  else
    v_match := regexp_match(coalesce(v_level,''), '(?i)(year|grade|class)[[:space:]]*([0-9]{1,2})');
    if v_match is null then v_match := regexp_match(coalesce(v_level,''), '([0-9]{1,2})'); end if;
    if v_match is not null then
      v_year := (v_match[array_length(v_match,1)])::integer;
      v_key_stage := case when v_year between 1 and 2 then 'KS1' when v_year between 3 and 6 then 'KS2'
        when v_year between 7 and 9 then 'KS3' when v_year between 10 and 11 then 'KS4'
        when v_year between 12 and 13 then 'KS5' else null end;
    end if;
  end if;
  if v_key_stage is null then raise exception 'Could not work out this student''s Key Stage from their year or grade.'; end if;

  select r.rate_usd, r.rate_kes into v_rate_usd, v_rate_kes
  from public.tuition_session_rates r
  where r.key_stage = v_key_stage and r.session_type = p_session_type;
  if v_rate_kes is null or v_rate_kes <= 0 then
    raise exception 'Set the % session rate for % first.', case p_session_type when 'group' then 'small group' else 'one-on-one' end, v_key_stage;
  end if;

  return query
    insert into public.tuition_lesson_packages
      (student_id, academic_year_start, semester, amount, lessons_purchased, lessons_remaining, status, session_type, rate_usd)
    values
      (p_student_id, p_academic_year_start, p_semester, v_rate_kes * 5, 5, 5, 'paid', p_session_type, v_rate_usd)
    returning *;
end;
$$;
revoke all on function public.record_tuition_lesson_package(uuid, integer, text, text) from public, anon;
grant execute on function public.record_tuition_lesson_package(uuid, integer, text, text) to authenticated;

-- ---------------------------------------------------------------------
-- 4. Tuition students unlock with prepaid lessons (full-time logic is unchanged)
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
  );
$$;

-- ---------------------------------------------------------------------
-- 5. A student's own attendance (one row per lesson the teacher marked them on)
-- ---------------------------------------------------------------------
create or replace function public.my_attendance()
returns table (log_date date, course text, status text)
language sql stable security definer set search_path = public as $$
  select al.date, al.course, r.value ->> 'status'
  from public.attendance_log al
  cross join lateral jsonb_array_elements(al.records) as r(value)
  where auth.uid() is not null
    and r.value ->> 'studentId' = auth.uid()::text
  order by al.date desc, al.course;
$$;
revoke all on function public.my_attendance() from public, anon;
grant execute on function public.my_attendance() to authenticated;

-- ---------------------------------------------------------------------
-- 6. The teacher's register: enrolled students + tuition students booked that weekday
-- ---------------------------------------------------------------------
create or replace function public.teacher_attendance_roster(p_course uuid, p_date date)
returns table (student_id uuid, name text, learning_type text)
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
    select p.id, p.name::text, p.learning_type::text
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

-- Check: the ten rates and the five-lesson pack price in USD and KES.
select key_stage, session_type, rate_usd, rate_kes,
       rate_usd * 5 as pack_usd, rate_kes * 5 as pack_kes
from public.tuition_session_rates
order by session_type, key_stage;
