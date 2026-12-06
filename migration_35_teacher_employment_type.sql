-- Teacher employment type (full-time / part-time) on the teacher profile.
--
-- teacher_applications.employment_type has existed since migration_24 (the
-- applicant picks it on apply-teacher.html) but it was never copied onto the
-- teacher account, so the admin portal could not see who is full-time vs
-- part-time. This adds profiles.employment_type and back-fills it from each
-- teacher's most recent application that has a value.
--
-- Safe to re-run (idempotent). Run after migration_24.

alter table public.profiles
  add column if not exists employment_type text;

alter table public.profiles
  drop constraint if exists profiles_employment_type_check;
alter table public.profiles
  add constraint profiles_employment_type_check
  check (employment_type is null or employment_type in ('full-time', 'part-time'));

-- Back-fill only where the profile has no value yet, so admin edits are never
-- overwritten. Latest application per teacher email wins.
update public.profiles p
set employment_type = sub.employment_type
from (
  select distinct on (lower(trim(email)))
         lower(trim(email)) as email_key,
         employment_type
  from public.teacher_applications
  where employment_type in ('full-time', 'part-time')
  order by lower(trim(email)), submitted_at desc nulls last
) sub
where p.role = 'teacher'
  and p.employment_type is null
  and lower(trim(p.email)) = sub.email_key;
