-- Teacher applications: full-time or part-time position, chosen by the applicant in apply-teacher.html.
-- Safe to run more than once. Existing applications keep a blank value.
alter table public.teacher_applications
  add column if not exists employment_type text;

alter table public.teacher_applications
  drop constraint if exists teacher_applications_employment_type_check;
alter table public.teacher_applications
  add constraint teacher_applications_employment_type_check
  check (employment_type is null or employment_type in ('full-time', 'part-time'));