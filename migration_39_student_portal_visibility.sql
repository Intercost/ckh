-- migration_39_student_portal_visibility.sql
--
-- Student portal visibility fixes (December 2026):
--
--  1. lesson_recordings: tuition students have no course_enrollments rows
--     (auto-enrolment is full-time only), so can_view_recording_for_student()
--     always returned false for them and the Resources Library "Recorded
--     Lessons" section was always empty. The function now also matches a
--     tuition student against the courses their curriculum/grade can book
--     (same rule as the timetable). learning_labels_match /
--     canonical_learning_label are NOT changed - only called.
--
--  2. virtual_classes: the table was created outside the migrations, so no
--     student read policy exists and students see zero live classes. Adds a
--     permissive SELECT policy scoped to classes taught by teachers of
--     courses the student is enrolled in / can book (tuition: curriculum +
--     grade match). The whole block is guarded so the migration still
--     succeeds if the table is ever missing.
--
--  3. tuition_bookings.is_demo: marks the one free 30-minute demo booking so
--     the portals can show "10:00-10:30 - Free demo". The underlying slot
--     stays a normal one-hour reservation - attendance, booking validation
--     and conflict rules are unchanged (the demo is still decided by the
--     first lesson the teacher marks present, migration_28).
--
--  4. tuition_bookings.updated_at: set when a booking is cancelled, so the
--     notification bell can show recent "Booking cancelled" entries.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_33 (it replaces can_view_recording_for_student).

-- ---------------------------------------------------------------------------
-- 1. Recorded lessons visible to tuition students
-- ---------------------------------------------------------------------------
create or replace function public.can_view_recording_for_student(p_student uuid, p_subject text, p_grade text)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
    from public.course_enrollments e
    join public.courses c on c.id = e.course_id
    where e.student_id = p_student
      and (
        (nullif(btrim(coalesce(p_subject, '')), '') is not null
          and public.learning_labels_match(c.name, p_subject)
          and (nullif(btrim(coalesce(p_grade, '')), '') is null
               or nullif(btrim(coalesce(c.grade, '')), '') is null
               or public.course_grade_matches(c.grade, p_grade)))
        or (nullif(btrim(coalesce(p_subject, '')), '') is null
            and nullif(btrim(coalesce(p_grade, '')), '') is not null
            and public.course_grade_matches(c.grade, p_grade))
        or (nullif(btrim(coalesce(p_subject, '')), '') is null
            and nullif(btrim(coalesce(p_grade, '')), '') is null)
      )
  )
  or exists (
    -- Tuition students are never rows in course_enrollments; they "see" every
    -- course matching their curriculum and grade (same rule as the student
    -- timetable page and the teacher_availability/timetable RLS policies).
    select 1
    from public.profiles sp
    join public.courses c
      on public.learning_labels_match(c.curriculum, sp.curriculum)
     and public.course_grade_matches(c.grade, sp.grade)
    where sp.id = p_student
      and sp.role = 'student'
      and lower(coalesce(sp.learning_type, '')) = 'tuition'
      and (
        (nullif(btrim(coalesce(p_subject, '')), '') is not null
          and public.learning_labels_match(c.name, p_subject)
          and (nullif(btrim(coalesce(p_grade, '')), '') is null
               or nullif(btrim(coalesce(c.grade, '')), '') is null
               or public.course_grade_matches(c.grade, p_grade)))
        or (nullif(btrim(coalesce(p_subject, '')), '') is null
            and nullif(btrim(coalesce(p_grade, '')), '') is not null
            and public.course_grade_matches(c.grade, p_grade))
        or (nullif(btrim(coalesce(p_subject, '')), '') is null
            and nullif(btrim(coalesce(p_grade, '')), '') is null)
      )
  );
$$;

revoke all on function public.can_view_recording_for_student(uuid, text, text) from public;
grant execute on function public.can_view_recording_for_student(uuid, text, text) to authenticated;

-- student_can_view_recording() is unchanged: it already calls
-- student_portal_unlocked() + can_view_recording_for_student().

-- ---------------------------------------------------------------------------
-- 2. Live classes (virtual_classes) readable by the right students
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'virtual_classes'
  ) then
    execute 'alter table public.virtual_classes enable row level security';

    execute 'drop policy if exists "virtual_classes_student_read" on public.virtual_classes';
    execute $pol$
      create policy "virtual_classes_student_read" on public.virtual_classes
        for select using (
          public.student_portal_unlocked()
          and exists (
            select 1
            from public.profiles p
            join public.courses c
              on c.teacher_id = virtual_classes.teacher_id
              or public.learning_labels_match(c.name, virtual_classes.subject)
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
        )
    $pol$;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3./4. Demo flag + cancellation timestamp on tuition bookings
-- ---------------------------------------------------------------------------
alter table public.tuition_bookings
  add column if not exists is_demo boolean not null default false,
  add column if not exists updated_at timestamptz;

-- One free demo booking per student per term (the slot itself stays a normal
-- one-hour reservation; only the display changes to 30 minutes).
create unique index if not exists tuition_bookings_one_demo_per_term
  on public.tuition_bookings (student_id, academic_year_start, semester)
  where is_demo and status = 'booked';

-- The backfill UPDATE would fire validate_tuition_booking(), which refuses any
-- write made outside a signed-in student session (auth.uid() is null in the SQL
-- editor). Pause that one trigger for the backfill and turn it back on right after.
alter table public.tuition_bookings disable trigger trg_validate_tuition_booking;

-- Backfill: for students who have not used their demo yet, treat their
-- earliest booking of the current term as the demo booking. Best effort -
-- new bookings set the flag from the portal. Guarded so the migration still
-- works if migration_28 (tuition_demo_lessons) was never run.
do $$
begin
  if exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'tuition_demo_lessons'
  ) then
    execute $upd$
      update public.tuition_bookings b
      set is_demo = true
      where b.status = 'booked'
        and b.is_demo = false
        and b.academic_year_start = public.current_semester_year_start()
        and b.semester = public.current_semester_name()
        and b.id in (
          select distinct on (student_id) id
          from public.tuition_bookings
          where status = 'booked'
            and academic_year_start = public.current_semester_year_start()
            and semester = public.current_semester_name()
          order by student_id, created_at, id
        )
        and not exists (
          select 1 from public.tuition_demo_lessons d where d.student_id = b.student_id
        )
    $upd$;
  else
    execute $upd$
      update public.tuition_bookings b
      set is_demo = true
      where b.status = 'booked'
        and b.is_demo = false
        and b.academic_year_start = public.current_semester_year_start()
        and b.semester = public.current_semester_name()
        and b.id in (
          select distinct on (student_id) id
          from public.tuition_bookings
          where status = 'booked'
            and academic_year_start = public.current_semester_year_start()
            and semester = public.current_semester_name()
          order by student_id, created_at, id
        )
    $upd$;
  end if;
end $$;

alter table public.tuition_bookings enable trigger trg_validate_tuition_booking;
