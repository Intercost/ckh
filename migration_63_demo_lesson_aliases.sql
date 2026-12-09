-- migration_63_demo_lesson_aliases.sql
--
-- Applicant subject strings in teacher_applications.cert_course_name look
-- like "English - First Language (Cambridge)" or "Chemistry
-- (Competency-Based Education)", while demo_lesson_topics.subject holds the
-- canonical name ("English", "Chemistry"). The client normalises both sides
-- (lowercase, drop "(...)", take the text before " - ") and then matches on
-- equality OR a per-subject alias list.
--
-- This migration adds the aliases column and seeds it. Idempotent - safe to
-- run more than once. Run AFTER migration_62.
--
--   Mathematics -> maths, math
--   English     -> english language, english literature, literature in english
--   all others  -> none (empty array)

alter table public.demo_lesson_topics
  add column if not exists aliases text[] not null default '{}';

update public.demo_lesson_topics
set aliases = array['maths', 'math']
where subject = 'Mathematics';

update public.demo_lesson_topics
set aliases = array['english language', 'english literature', 'literature in english']
where subject = 'English';

-- Verification (commented):
--   select subject, topic, aliases from public.demo_lesson_topics order by sort_order;
