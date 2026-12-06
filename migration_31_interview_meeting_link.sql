-- Teacher applications: dedicated column for the interview meeting link, and
-- expose it on the public tracking lookup so applicants see the link too.
-- Safe to re-run.
--
-- Until this runs, the code keeps the link inside teacher_applications.interview_details
-- as a "Meeting link: <url>" line, so nothing breaks in the meantime.

alter table public.teacher_applications
  add column if not exists interview_link text;

-- track_teacher_application gains a return column, and CREATE OR REPLACE cannot
-- change a function's return type, so it must be dropped and recreated.
drop function if exists public.track_teacher_application(text, text);

create function public.track_teacher_application(p_ref text, p_email text)
returns table (
  id text,
  name text,
  status application_status,
  submitted_at timestamptz,
  reviewed_at timestamptz,
  interview_at timestamptz,
  interview_details text,
  interview_link text,
  admin_note text
)
language sql
security definer
set search_path = public
as $$
  select a.id, a.name, a.status, a.submitted_at, a.reviewed_at, a.interview_at, a.interview_details, a.interview_link,
         case when a.status = 'more_info' then a.admin_note else null end
  from teacher_applications a
  where upper(a.id) = upper(trim(p_ref))
    and lower(trim(a.email)) = lower(trim(p_email))
  limit 1;
$$;

grant execute on function public.track_teacher_application(text, text) to anon, authenticated;
