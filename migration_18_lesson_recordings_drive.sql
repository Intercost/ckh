-- Lesson recordings stored in Google Drive (replaces the browser-recording /
-- Supabase Storage approach from migration_17).
--
-- The teacher records the class with Jitsi's own "record on this device"
-- option, then uploads the finished file from the portal's "Lessons Tracker"
-- page. The video goes straight from the teacher's browser to the school's
-- Google Drive; this table only stores the metadata and the Drive link.
--
-- Run in the Supabase SQL editor after the earlier migrations.
-- migration_17 and its tables are no longer used by the site. They can stay
-- (harmless) or be dropped later.

create table if not exists lesson_recordings (
  id                uuid primary key default gen_random_uuid(),
  -- virtual_classes.id kept as text so this works whatever type that id is.
  -- Not unique: a lesson recorded in two parts can have two uploads.
  class_id          text,
  teacher_id        uuid references profiles (id) on delete set null,
  teacher_name      text,
  title             text not null,          -- shown to students and admins
  file_name         text,                   -- the name the file has in Drive
  subject           text,
  grade             text,
  lesson_date       date not null,
  scheduled_at      timestamptz,
  duration_minutes  integer,
  notes             text,                   -- optional "topic covered"
  drive_file_id     text not null unique,
  drive_url         text not null,          -- https://drive.google.com/file/d/<id>/view
  size_bytes        bigint,
  created_at        timestamptz not null default now()
);

create index if not exists lesson_recordings_date    on lesson_recordings (lesson_date desc, created_at desc);
create index if not exists lesson_recordings_teacher on lesson_recordings (teacher_id, lesson_date desc);
create index if not exists lesson_recordings_class   on lesson_recordings (class_id);

-- Single-row-per-key settings the Edge Function keeps (e.g. the Drive folder id).
create table if not exists lesson_drive_settings (
  key    text primary key,
  value  text not null
);

alter table lesson_recordings     enable row level security;
alter table lesson_drive_settings enable row level security;

drop policy if exists "lesson_recordings_read" on lesson_recordings;

-- Who can SEE a recording row (and therefore its Drive link):
--   * admins: all of them
--   * a teacher: only their own
--   * students: any recording, once their admission is approved and paid
--     (the same rule the Live Classes page already uses)
create policy "lesson_recordings_read" on lesson_recordings
  for select using (
    is_admin()
    or (is_teacher() and teacher_id = auth.uid())
    or student_portal_unlocked()
  );

-- There are deliberately NO insert / update / delete policies on either table.
-- Every write goes through the `lesson-uploads` Edge Function with the service
-- role, so a browser can never forge a recording row or point one at a
-- different file. lesson_drive_settings has no policies at all, so it is not
-- readable from the browser either.
