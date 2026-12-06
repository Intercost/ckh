-- migration_41_duplicate_application_guard.sql
--
-- Duplicate-application guard for the public apply forms
-- (apply-student.html, apply-teacher.html).
--
-- Before saving, each form calls one of these functions once per submit
-- attempt. They return a BOOLEAN only: true when an application with the
-- same email (+ programme details) is already 'pending' or 'approved' and
-- was submitted in the last 30 days, false otherwise (including on any
-- internal error - the forms also fail open if the RPC is missing).
--
-- Why boolean and NOT the reference: track-application.html treats
-- reference + email as the two proofs of identity. Returning the reference
-- to anyone who merely knows an email address would let them track someone
-- else's application, read admin messages and upload documents - and would
-- confirm that an email has applied. A bare yes/no leaks far less.
--
-- "Same programme" means:
--   admissions:           same programme_name + curriculum + level
--   teacher_applications: overlapping cert_course_ids / cert_course_id
--
-- SECURITY DEFINER is required because applicants are not signed in and
-- cannot SELECT these tables. search_path is pinned to public. The functions
-- are executable by anon (the apply forms run signed-out) but expose no data
-- beyond the boolean.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor. The
-- earlier text-returning versions are dropped first because CREATE OR
-- REPLACE cannot change a function's return type.
-- Run AFTER migration_40 (order does not strictly matter).

drop function if exists public.find_recent_admission(text, text, text, text);
drop function if exists public.find_recent_teacher_application(text, uuid[]);

-- ---------------------------------------------------------------------------
-- Student admissions: same email + same programme/curriculum/level
-- ---------------------------------------------------------------------------
create function public.find_recent_admission(
  p_email      text,
  p_programme  text,
  p_curriculum text,
  p_level      text
)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
    from public.admissions a
    where p_email is not null
      and length(btrim(p_email)) > 3
      and lower(btrim(coalesce(a.email, ''))) = lower(btrim(p_email))
      and a.status in ('pending', 'approved')
      and a.submitted_at > now() - interval '30 days'
      and lower(coalesce(a.programme_name, '')) = lower(coalesce(p_programme, ''))
      and lower(coalesce(a.curriculum, '')) = lower(coalesce(p_curriculum, ''))
      and lower(coalesce(a.level, '')) = lower(coalesce(p_level, ''))
  );
$$;

revoke all on function public.find_recent_admission(text, text, text, text) from public;
grant execute on function public.find_recent_admission(text, text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Teacher applications: same email + overlapping vacancy (cert course)
-- ---------------------------------------------------------------------------
create function public.find_recent_teacher_application(
  p_email       text,
  p_course_ids  uuid[]
)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
    from public.teacher_applications t
    where p_email is not null
      and length(btrim(p_email)) > 3
      and lower(btrim(coalesce(t.email, ''))) = lower(btrim(p_email))
      and t.status in ('pending', 'approved')
      and t.submitted_at > now() - interval '30 days'
      and (
        t.cert_course_id = any(coalesce(p_course_ids, '{}'::uuid[]))
        or t.cert_course_ids && coalesce(p_course_ids, '{}'::uuid[])
      )
  );
$$;

revoke all on function public.find_recent_teacher_application(text, uuid[]) from public;
grant execute on function public.find_recent_teacher_application(text, uuid[]) to anon, authenticated;
