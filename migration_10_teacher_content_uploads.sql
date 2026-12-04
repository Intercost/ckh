-- Teacher uploads for course materials and assignment files.
-- Run after migration_9_semesters_and_timetable.sql.

alter table public.assignments
  add column if not exists course_id uuid references public.courses (id) on delete cascade,
  add column if not exists instructions text,
  add column if not exists attachment_path text,
  add column if not exists attachment_name text;

drop policy if exists "assignments_write" on public.assignments;
drop policy if exists "assignments_teacher_manage_own_courses" on public.assignments;
create policy "assignments_teacher_manage_own_courses" on public.assignments
  for all using (
    public.is_admin()
    or exists (
      select 1 from public.courses c
      where c.id = assignments.course_id
        and c.teacher_id = auth.uid()
    )
  )
  with check (
    public.is_admin()
    or exists (
      select 1 from public.courses c
      where c.id = assignments.course_id
        and c.teacher_id = auth.uid()
    )
  );

insert into storage.buckets (id, name, public, file_size_limit)
values ('teacher-uploads', 'teacher-uploads', false, 52428800)
on conflict (id) do update
set public = false,
    file_size_limit = 52428800;

drop policy if exists "teacher_uploads_teacher_insert" on storage.objects;
create policy "teacher_uploads_teacher_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'teacher-uploads'
    and (storage.foldername(objects.name))[1] = auth.uid()::text
    and exists (
      select 1 from public.courses c
      where c.id::text = (storage.foldername(objects.name))[2]
        and c.teacher_id = auth.uid()
    )
  );

drop policy if exists "teacher_uploads_read" on storage.objects;
create policy "teacher_uploads_read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'teacher-uploads'
    and (
      public.is_admin()
      or exists (
        select 1 from public.courses c
        where c.id::text = (storage.foldername(objects.name))[2]
          and c.teacher_id = auth.uid()
          and (storage.foldername(objects.name))[1] = auth.uid()::text
      )
      or (
        public.student_portal_unlocked()
        and exists (
          select 1
          from public.courses c
          join public.profiles p on p.id = auth.uid() and p.role = 'student'
          where c.id::text = (storage.foldername(objects.name))[2]
            and c.teacher_id::text = (storage.foldername(objects.name))[1]
            and (
              exists (
                select 1 from public.course_enrollments e
                where e.course_id = c.id and e.student_id = auth.uid()
              )
              or (
                lower(p.learning_type) = 'tuition'
                and public.learning_labels_match(c.curriculum, p.curriculum)
                and public.course_grade_matches(c.grade, p.grade)
              )
            )
        )
      )
    )
  );

drop policy if exists "teacher_uploads_teacher_delete" on storage.objects;
create policy "teacher_uploads_teacher_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'teacher-uploads'
    and (
      public.is_admin()
      or exists (
        select 1 from public.courses c
        where c.id::text = (storage.foldername(objects.name))[2]
          and c.teacher_id = auth.uid()
          and (storage.foldername(objects.name))[1] = auth.uid()::text
      )
    )
  );
