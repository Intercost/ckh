-- migration_50_ceo_recommendations_backfill.sql
--
-- Backfill teacher_application_recommendations (migration_48) from the
-- legacy recommended_at / recommended_by stamps (migration_40).
--
-- Why: before migration_48 the "Recommend" button only emailed the owner
-- and stamped recommended_at on the application. Those ~11 applicants
-- never got a row in teacher_application_recommendations, so the CEO's
-- Recommended Applicants page showed only post-migration_48
-- recommendations while Teacher Management still counted the old ones.
--
-- This inserts one 'pending' recommendation per stamped application that
-- does not already have a row, preserving who recommended it and when.
-- The admissions note was never stored for the old email flow, so note
-- stays null. ceo_status stays 'pending' so the CEO reviews them like
-- any other recommendation.
--
-- The AFTER INSERT trigger from migration_48 fires for each row, so CEO
-- admins also get a bell notification per backfilled applicant.
--
-- Idempotent: ON CONFLICT (application_id) DO NOTHING - safe to re-run.
-- Run AFTER migration_48.

insert into public.teacher_application_recommendations
  (application_id, recommended_by, recommended_at, note, ceo_status)
select a.id, a.recommended_by, a.recommended_at, null, 'pending'
from public.teacher_applications a
where a.recommended_at is not null
on conflict (application_id) do nothing;
