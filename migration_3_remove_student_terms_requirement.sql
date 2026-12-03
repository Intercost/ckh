-- ============================================================================
-- Migration 3: Student Terms & Conditions are no longer compulsory.
--
-- The application forms no longer ask students to accept/sign the T&Cs, so the
-- CHECK constraint that rejected any admission without agreement_accepted = true
-- must go, otherwise every new application insert fails.
--
-- Run this ONCE in the Supabase SQL editor against the LIVE project BEFORE (or
-- together with) deploying the updated apply-student.html / index.html / db.js.
-- The agreement_* columns are kept, so past sign-offs remain on record.
-- Safe to re-run.
-- ============================================================================

alter table admissions drop constraint if exists admissions_agreement_required;
