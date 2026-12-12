-- migration_71: let admins mark a scheduled teacher interview as done.
-- Additive, nullable. The interviews page treats an interview as done only when
-- interview_done_at >= interview_at, so rescheduling to a later time reopens it
-- automatically without touching this column.
alter table public.teacher_applications
  add column if not exists interview_done_at timestamptz;
