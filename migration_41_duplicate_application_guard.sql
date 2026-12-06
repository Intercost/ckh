-- migration_41_duplicate_application_guard.sql
--
-- Duplicate-application guard for the public apply forms
-- (apply-student.html, apply-teacher.html).
--
-- Before saving, each form calls one of these functions with the applicant's
-- email (+ programme details). The function returns ONLY the reference
-- (ADM-... / JOB-...) of a matching application that is still 'pending' or
-- 'approved' and was submitted in the last 30 days - or NULL when there is
-- no match. It never returns any other applicant data, so it is safe to
-- expose to anon (unsigned) callers: the caller must already know the email
-- they are checking.
--
-- "Same programme" means:
--   admissions:           same programme_name + curriculum + level
--   teacher_applications: overlapping cert_course_ids / cert_course_id
--
-- SECURITY DEFINER is required because applicants are not signed in and
-- cannot SELECT these tables. search_path is pinned to public.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_40 (order does not strictly matter).

-- ---------------------------------------------------------------------------
-- Student admissions: same email + same programme/curriculum/level
-- ---------------------------------------------------------------------------
create or replace function public.find_recent_admission(
  p_email      text,
  p_programme  text,
  p_curriculum text,
  p_level      text
)
returns text
language sql stable security definer set search_path = public
as $$
  select a.id
  from public.admissions a
  where p_email is not null
    and length(btrim(p_email)) > 3
    and lower(btrim(coalesce(a.email, ''))) = lower(btrim(p_email))
    and a.status in ('pending', 'approved')
    and a.submitted_at > now() - interval '30 days'
    and lower(coalesce(a.programme_name, '')) = lower(coalesce(p_programme, ''))
    and lower(coalesce(a.curriculum, '')) = lower(coalesce(p_curriculum, ''))
    and lower(coalesce(a.level, '')) = lower(coalesce(p_level, ''))
  order by a.submitted_at desc
  limit 1;
$$;

revoke all on function public.find_recent_admission(text, text, text, text) from public;
grant execute on function public.find_recent_admission(text, text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Teacher applications: same email + overlapping vacancy (cert course)
-- ---------------------------------------------------------------------------
create or replace function public.find_recent_teacher_application(
  p_email       text,
  p_course_ids  uuid[]
)
returns text
language sql stable security definer set search_path = public
as $$
  select t.id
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
  order by t.submitted_at desc
  limit 1;
$$;

revoke all on function public.find_recent_teacher_application(text, uuid[]) from public;
grant execute on function public.find_recent_teacher_application(text, uuid[]) to anon, authenticated;
