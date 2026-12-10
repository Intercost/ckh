-- ===========================================================================
-- migration_67_one_to_one_class_privacy.sql
--
-- BUG: a one-to-one tuition live class leaked to every student who could
-- "see" the teacher's subject. The virtual_classes_student_read policy
-- (migration_39) showed a class to ANY student enrolled in - or able to
-- book - a course matching the class subject/teacher, so a class created
-- for one booked tuition student appeared in other students' portals.
--
-- Model after this migration:
--   * virtual_classes.student_id SET   -> one-to-one class: visible ONLY
--     to that student (plus the teacher who owns it and admins, via the
--     pre-existing teacher/admin policies which are untouched).
--   * virtual_classes.student_id NULL  -> course class: visible ONLY to
--     students actually enrolled (course_enrollments) in a matching
--     course. Tuition students no longer see course classes through the
--     curriculum+grade "can book" rule - they see their own booked
--     one-to-one classes instead.
--
-- Audit coverage in the same file:
--   * lesson_recordings: a recording uploaded for a one-to-one class
--     (class_id -> virtual_classes.id) is hidden from every other
--     student, and from parents whose child is not that student.
--   * Assignments are course-scoped via course_enrollments already -
--     one-to-one classes never create assignments, nothing to change.
--   * Notifications are computed per-user from rows the user can already
--     read (tuition_bookings RLS is per student/teacher) - no per-class
--     notification exists, nothing to change.
--
-- Idempotent. Run AFTER migration_66.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. virtual_classes: link a class to ONE student (one-to-one tuition)
-- ---------------------------------------------------------------------------
alter table public.virtual_classes
  add column if not exists student_id uuid references public.profiles(id) on delete set null,
  add column if not exists booking_id uuid references public.tuition_bookings(id) on delete set null;

create index if not exists virtual_classes_student_idx
  on public.virtual_classes (student_id) where student_id is not null;

-- ---------------------------------------------------------------------------
-- 2. Student read policy: one-to-one -> only that student; course class ->
--    only enrolled students (course_enrollments), never "can book" tuition.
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
          and (
            -- One-to-one tuition class: ONLY the booked student.
            (virtual_classes.student_id is not null
             and virtual_classes.student_id = auth.uid())
            or
            -- Course class: ONLY students enrolled in a matching course.
            (virtual_classes.student_id is null
             and exists (
               select 1
               from public.profiles p
               join public.courses c
                 on c.teacher_id = virtual_classes.teacher_id
                 or public.learning_labels_match(c.name, virtual_classes.subject)
               where p.id = auth.uid()
                 and p.role = 'student'
                 and exists (
                   select 1 from public.course_enrollments e
                   where e.course_id = c.id and e.student_id = auth.uid()
                 )
             ))
          )
        )
    $pol$;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. lesson_recordings: hide recordings of one-to-one classes from
--    everyone except that student (and their parents).
-- ---------------------------------------------------------------------------

-- True when the recording's class is NOT a private one-to-one class, or
-- the given student IS that class's student. class_id may be null/empty
-- or point at a non-virtual-class id - those stay visible as before.
create or replace function public.recording_class_visible_to(p_student uuid, p_class_id text)
returns boolean
language sql stable security definer set search_path = public
as $$
  select p_class_id is null
      or btrim(p_class_id) = ''
      or not exists (
        select 1
        from public.virtual_classes vc
        where vc.id::text = p_class_id
          and vc.student_id is not null
      )
      or exists (
        select 1
        from public.virtual_classes vc
        where vc.id::text = p_class_id
          and vc.student_id = p_student
      );
$$;

revoke all on function public.recording_class_visible_to(uuid, text) from public;
grant execute on function public.recording_class_visible_to(uuid, text) to authenticated;

drop policy if exists "lesson_recordings_read" on public.lesson_recordings;
create policy "lesson_recordings_read" on public.lesson_recordings
  for select using (
    public.is_admin()
    or (public.is_teacher() and teacher_id = auth.uid())
    or (public.student_portal_unlocked()
        and public.student_can_view_recording(subject, grade)
        and public.recording_class_visible_to(auth.uid(), class_id))
  );

drop policy if exists lesson_recordings_parent_read on public.lesson_recordings;
create policy lesson_recordings_parent_read on public.lesson_recordings
  for select using (
    public.is_parent()
    and exists (
      select 1
      from public.parent_students ps
      where ps.parent_id = auth.uid()
        and public.can_view_recording_for_student(ps.student_id, lesson_recordings.subject, lesson_recordings.grade)
        -- a one-to-one class recording is only visible to the parent of
        -- THAT student, not to parents of classmates
        and (
          lesson_recordings.class_id is null or btrim(lesson_recordings.class_id) = ''
          or not exists (
            select 1 from public.virtual_classes vc
            where vc.id::text = lesson_recordings.class_id and vc.student_id is not null
              and vc.student_id <> ps.student_id
          )
        )
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Teacher-side write stays as it was (teacher policies live outside the
--    migrations); the new student_id/booking_id columns are set through the
--    same insert the teacher portal already performs.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- REVIEW (run manually, read-only): one-to-one classes and who can see them.
-- ---------------------------------------------------------------------------
-- select vc.id, vc.title, vc.scheduled_at, vc.student_id, p.name as student
-- from public.virtual_classes vc left join public.profiles p on p.id = vc.student_id
-- where vc.student_id is not null order by vc.scheduled_at desc;
