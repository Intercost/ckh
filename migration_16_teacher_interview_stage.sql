-- Teacher applications: add an "Interview & Demo" stage between review and final approval.
-- Run this in the Supabase SQL editor BEFORE deploying the code that uses it.

alter type application_status add value if not exists 'interview';

alter table teacher_applications
  add column if not exists interview_at timestamptz,
  add column if not exists interview_details text;

-- Public tracking lookup for teacher applicants (no login, no account needed).
-- Returns a single row ONLY when the reference AND the email both match, and exposes
-- just the fields the tracking page needs. The admin note is only shown when more
-- information was requested from the applicant.
create or replace function track_teacher_application(p_ref text, p_email text)
returns table (
  id text,
  name text,
  status application_status,
  submitted_at timestamptz,
  reviewed_at timestamptz,
  interview_at timestamptz,
  interview_details text,
  admin_note text
)
language sql
security definer
set search_path = public
as $$
  select a.id, a.name, a.status, a.submitted_at, a.reviewed_at, a.interview_at, a.interview_details,
         case when a.status = 'more_info' then a.admin_note else null end
  from teacher_applications a
  where upper(a.id) = upper(trim(p_ref))
    and lower(trim(a.email)) = lower(trim(p_email))
  limit 1;
$$;

grant execute on function track_teacher_application(text, text) to anon, authenticated;
