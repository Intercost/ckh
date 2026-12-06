-- migration_37_teacher_application_equipment.sql
--
-- Equipment questions on the teacher application form (apply-teacher.html):
--   has_computer    - has a laptop or desktop computer to teach on (required to apply)
--   has_pen_tablet  - has access to a pen / graphics tablet
--   other_device    - what they will use to write or show working when they have no pen tablet
--
-- The admin sees these in the "View" popup on Teacher Management.
-- Older applications keep NULLs and show as "Not asked on this application".
-- Idempotent: safe to re-run in the Supabase SQL editor.

alter table public.teacher_applications
  add column if not exists has_computer boolean,
  add column if not exists has_pen_tablet boolean,
  add column if not exists other_device text;
