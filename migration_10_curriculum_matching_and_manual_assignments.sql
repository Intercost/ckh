-- =====================================================================
-- Migration 10: fix curriculum matching + support manual admin overrides
--
-- WHY THIS EXISTS
-- The student application form saves curriculum as "CBC", "IB",
-- "Cambridge IGCSE", "Pearson Edexcel" or "Other", but subjects/courses
-- (created from Open Vacancies) use the longer names "Competency-Based
-- Education", "International Baccalaureate" and "Cambridge International".
-- learning_labels_match() compared those strings literally, so CBC / IB /
-- Cambridge IGCSE students were never auto-enrolled in their classes and
-- therefore saw an empty timetable. Only "Pearson Edexcel" happened to work.
--
-- WHAT IT DOES
--  1. Teaches learning_labels_match() that CBC = Competency-Based Education,
--     IB = International Baccalaureate, Cambridge IGCSE = Cambridge
--     International, Edexcel = Pearson Edexcel.
--  2. Adds course_enrollments.source ('auto' | 'manual') so an admin's manual
--     enrolments are never wiped by the automatic sync.
--  3. Adds sync_student_enrollments() and re-runs it automatically whenever a
--     student's grade / curriculum / learning type changes (including when an
--     admin edits the student by hand).
--  4. Backfills enrolments for every existing student (this is what fixes
--     students who were already approved but see no classes).
--
-- Run once in the Supabase SQL editor. Safe to re-run.
-- =====================================================================

-- 1. Canonical labels --------------------------------------------------
create or replace function public.canonical_learning_label(label text)
returns text
language sql
immutable
as $$
  select case
    when v = '' then ''
    when v ~ '[0-9]' then v
    when v ~ 'competency' or v in ('cbc', 'cbe') then 'cbc'
    when v ~ 'baccalaureate' or v = 'ib' then 'ib'
    when v ~ 'edexcel' or v ~ 'pearson' then 'edexcel'
    when v ~ 'cambridge' or v ~ 'igcse' then 'cambridge'
    else v
  end
  from (
    select regexp_replace(
      regexp_replace(lower(coalesce(label, '')), '(^|[^a-z0-9])(year|grade|class|level)([^a-z0-9]|$)', ' ', 'gi'),
      '[^a-z0-9]', '', 'g'
    ) as v
  ) cleaned;
$$;

create or replace function public.learning_labels_match(left_label text, right_label text)
returns boolean
language sql
immutable
as $$
  select l <> '' and r <> '' and (
    l = r
    or (
      l not in ('cbc', 'ib', 'edexcel', 'cambridge')
      and r not in ('cbc', 'ib', 'edexcel', 'cambridge')
      and l !~ '[0-9]'
      and r !~ '[0-9]'
      and (position(l in r) > 0 or position(r in l) > 0)
    )
  )
  from (
    select public.canonical_learning_label(left_label) as l,
           public.canonical_learning_label(right_label) as r
  ) s;
$$;

-- 2. Manual vs automatic enrolments -----------------------------------
alter table course_enrollments
  add column if not exists source text not null default 'auto';
alter table course_enrollments drop constraint if exists course_enrollments_source_check;
alter table course_enrollments
  add constraint course_enrollments_source_check check (source in ('auto', 'manual'));

-- 3. Re-sync one student's AUTOMATIC enrolments ------------------------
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
begin
  select * into v_student from profiles where id = p_student_id and role = 'student';
  if not found then return; end if;

  v_eligible := lower(coalesce(v_student.learning_type, '')) = 'full-time'
    and exists (
      select 1 from admissions a
      where a.student_id = v_student.id
        and a.status = 'approved'
        and (a.submitted_at, a.id) = (
          select l.submitted_at, l.id
          from admissions l
          where l.student_id = v_student.id
          order by l.submitted_at desc, l.id desc
          limit 1
        )
    );

  -- Only ever touch automatic rows; manual ones belong to the admin.
  delete from course_enrollments e
  using courses c
  where e.student_id = v_student.id
    and e.source = 'auto'
    and c.id = e.course_id
    and not (
      v_eligible
      and public.learning_labels_match(v_student.curriculum, c.curriculum)
      and public.course_grade_matches(c.grade, v_student.grade)
    );

  if v_eligible then
    for v_course in
      select c.id
      from courses c
      where public.learning_labels_match(v_student.curriculum, c.curriculum)
        and public.course_grade_matches(c.grade, v_student.grade)
    loop
      begin
        insert into course_enrollments (student_id, course_id, source)
        values (v_student.id, v_course.id, 'auto')
        on conflict (student_id, course_id) do nothing;
      exception when others then
        -- e.g. a timetable clash: skip this class, keep going.
        raise warning 'Could not auto-enrol student % in course %: %', p_student_id, v_course.id, sqlerrm;
      end;
    end loop;
  end if;
end;
$$;

revoke all on function public.sync_student_enrollments(uuid) from public, anon, authenticated;

create or replace function public.resync_enrollments_on_profile_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.role = 'student' then
    perform public.sync_student_enrollments(new.id);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_profile_resync_enrollments on profiles;
create trigger trg_profile_resync_enrollments
  after update of grade, curriculum, learning_type on profiles
  for each row execute procedure public.resync_enrollments_on_profile_change();

-- Approval of an admission now just updates the profile and re-syncs.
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

-- When a course's curriculum/grade changes (or a course is created),
-- re-sync AUTOMATIC enrolments only. Manual ones are left alone.
create or replace function public.sync_course_enrollments()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student record;
begin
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
        select 1 from admissions a
        where a.student_id = p.id
          and a.status = 'approved'
          and (a.submitted_at, a.id) = (
            select l.submitted_at, l.id
            from admissions l
            where l.student_id = p.id
            order by l.submitted_at desc, l.id desc
            limit 1
          )
      )
  loop
    begin
      insert into course_enrollments (student_id, course_id, source)
      values (v_student.id, new.id, 'auto')
      on conflict (student_id, course_id) do nothing;
    exception when others then
      raise warning 'Could not auto-enrol student % in course %: %', v_student.id, new.id, sqlerrm;
    end;
  end loop;
  return new;
end;
$$;

-- 4. Backfill: fixes students who are already approved but see no classes
do $$
declare
  s record;
begin
  for s in select id from profiles where role = 'student' loop
    perform public.sync_student_enrollments(s.id);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------
-- Diagnostic (run manually if a student still sees nothing). Replace the
-- email. Every column should be filled in / true for classes to show.
-- ---------------------------------------------------------------------
-- select p.email, p.curriculum, p.grade, p.learning_type,
--        (select a.status from admissions a where a.student_id = p.id
--           order by a.submitted_at desc limit 1)               as latest_admission,
--        (select count(*) from course_enrollments e where e.student_id = p.id) as enrolments
-- from profiles p where lower(p.email) = lower('student@example.com');
-- (The portal also stays locked until Finance marks the CURRENT semester
--  fee as paid: select * from semester_fee_payments where student_id = '<id>';)
