-- Teacher applications can include multiple subject/curriculum vacancies and a TSC number.
-- Run after migration_11_multi_teacher_subjects.sql.
alter table public.teacher_applications
  add column if not exists tsc_number text,
  add column if not exists cert_course_ids uuid[] not null default '{}';

update public.teacher_applications
set cert_course_ids = array[cert_course_id]
where cert_course_id is not null and cardinality(cert_course_ids) = 0;
