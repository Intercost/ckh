-- =====================================================================
-- migration_5_remove_dummy_data.sql
-- Run once in the Supabase SQL editor.
--
-- Removes the placeholder rows that schema.sql used to seed, which new
-- students were seeing in their portal (e.g. "94% attendance, 3 absences").
-- The student dashboard no longer reads the `attendance` table at all, but
-- the row is deleted too so it can't surface anywhere else.
-- =====================================================================

-- 1. Placeholder school-wide attendance row (94 / 3 / 'This term').
delete from attendance
where percentage = 94 and absences = 3 and term = 'This term';

-- 2. Placeholder courses seeded by schema.sql. Only rows that still match the
--    seed exactly (same name + room, no teacher assigned) are removed, so any
--    real course a teacher created is left alone.
delete from courses
where teacher is null
  and (name, room) in (
    ('Additional Mathematics', 'Room 4'),
    ('English Language',       'Room 2'),
    ('Combined Science',       'Lab 1')
  );

-- Check what is left:
--   select * from attendance;
--   select name, teacher, room from courses;
