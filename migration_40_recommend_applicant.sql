-- migration_40_recommend_applicant.sql
--
-- Admin "Recommend" action on teacher applications (admin/teachers.html):
-- emails the school owner a summary of the applicant with secure document
-- links, and records that it happened WITHOUT changing the status.
--
--  teacher_applications gains:
--    recommended_at  timestamptz - when the owner was last sent this applicant
--    recommended_by  uuid        - the admin who sent it (profiles.id)
--    recommended_note text       - the admin's optional note (max 1000 chars
--                                  enforced client-side)
--
-- Security: no new policies are needed. The existing
--   "teacher_apps_admin_all"  FOR ALL  USING (is_admin())
-- policy already means ONLY admins can UPDATE teacher_applications, so these
-- columns can only be written by admins. Applicants can still SELECT their
-- own row via "teacher_apps_select_own" (email match) - that policy is
-- row-level and cannot hide single columns; recommended_at/note are visible
-- to the applicant if they query the table directly. The tracking page and
-- portal UIs do not display them.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_39 (order does not strictly matter, but keep numbering).

alter table public.teacher_applications
  add column if not exists recommended_at timestamptz,
  add column if not exists recommended_by uuid references public.profiles (id) on delete set null,
  add column if not exists recommended_note text;

-- Helpful for "which applicants were recommended" lookups.
create index if not exists idx_teacher_apps_recommended
  on public.teacher_applications (recommended_at desc)
  where recommended_at is not null;
