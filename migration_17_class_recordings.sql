-- Browser-based class recording (route A).
-- This migration only stores METADATA. The video files themselves live in a
-- private Cloudflare R2 bucket and are reached through the `recordings` Edge
-- Function. Run in the Supabase SQL editor after the earlier migrations.

create table if not exists class_recordings (
  id                uuid primary key default gen_random_uuid(),
  -- virtual_classes.id kept as text so this works whatever type that id is
  class_id          text not null unique,
  teacher_id        uuid references profiles (id) on delete set null,
  teacher_name      text,
  class_title       text,
  subject           text,
  grade             text,
  scheduled_at      timestamptz,
  duration_minutes  integer,
  status            text not null default 'recording'
                      check (status in ('recording', 'stopped', 'ended')),
  -- how many times the teacher's screen share stopped mid-class
  gap_count         integer not null default 0,
  -- admin pressed "Keep": exempt from automatic deletion
  keep              boolean not null default false,
  expires_at        timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create table if not exists class_recording_parts (
  id                uuid primary key default gen_random_uuid(),
  recording_id      uuid not null references class_recordings (id) on delete cascade,
  part_index        integer not null check (part_index >= 0),
  object_key        text not null,
  size_bytes        bigint,
  duration_seconds  integer,
  uploaded          boolean not null default false,
  created_at        timestamptz not null default now(),
  unique (recording_id, part_index)
);

create table if not exists class_recording_events (
  id                uuid primary key default gen_random_uuid(),
  recording_id      uuid not null references class_recordings (id) on delete cascade,
  event             text not null,
  detail            text,
  created_at        timestamptz not null default now()
);

create index if not exists class_recordings_created on class_recordings (created_at desc);
create index if not exists class_recordings_expiry on class_recordings (expires_at) where keep = false;
create index if not exists class_recording_parts_rec on class_recording_parts (recording_id, part_index);
create index if not exists class_recording_events_rec on class_recording_events (recording_id, created_at);

-- Only admins may read recording metadata. There are deliberately NO insert /
-- update / delete policies: every write goes through the Edge Function using
-- the service role, so a teacher cannot edit or hide their own recording
-- records from the browser.
alter table class_recordings       enable row level security;
alter table class_recording_parts  enable row level security;
alter table class_recording_events enable row level security;

drop policy if exists "class_recordings_admin_read" on class_recordings;
drop policy if exists "class_recording_parts_admin_read" on class_recording_parts;
drop policy if exists "class_recording_events_admin_read" on class_recording_events;

create policy "class_recordings_admin_read" on class_recordings
  for select using (is_admin());
create policy "class_recording_parts_admin_read" on class_recording_parts
  for select using (is_admin());
create policy "class_recording_events_admin_read" on class_recording_events
  for select using (is_admin());

-- OPTIONAL: automatic daily purge even if no admin opens the Recordings page.
-- The Edge Function already purges expired recordings every time the admin
-- page loads. To also run it on a schedule, enable the pg_cron and pg_net
-- extensions (Database > Extensions), then run this once, replacing the two
-- placeholders:
--
-- select cron.schedule(
--   'purge-class-recordings', '0 3 * * *',
--   $$ select net.http_post(
--        url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/recordings',
--        headers := jsonb_build_object(
--          'Content-Type', 'application/json',
--          'Authorization', 'Bearer YOUR-SERVICE-ROLE-KEY'),
--        body := '{"action":"purge"}'::jsonb) $$);
