-- Parent / guardian details captured on the student application form.
-- Stored as a JSON array: [{ "name": "...", "email": "...", "phone": "..." }, ...]
-- The first entry is the primary parent / guardian (required on the form).
-- Safe to run more than once.

alter table public.admissions
  add column if not exists parents jsonb not null default '[]'::jsonb;