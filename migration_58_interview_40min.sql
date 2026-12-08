-- migration_58_interview_40min.sql
-- Raises the written interview from 30 to 40 minutes.
--
-- The database is the authority for the exam deadline: interview_start(),
-- interview_save(), interview_submit() and the expiry sweeper all compute
-- least(started_at + _ivf_minutes(), submit_by) through this one function,
-- so redefining it here updates every path at once. The client constant
-- INTERVIEW_FORM_MINUTES in js/interview-questions.js is now 40 to match.
--
-- Idempotent: safe to run more than once. Does not touch stored answers or
-- assessments - only the function body changes.

create or replace function public._ivf_minutes()
returns integer
language sql immutable set search_path = public
as $$ select 40; $$;

revoke all on function public._ivf_minutes() from public, anon, authenticated;
