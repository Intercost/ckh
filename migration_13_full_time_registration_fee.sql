-- Record whether a semester payment included the one-time full-time registration fee.
-- Run after migration_9_semesters_and_timetable.sql.
alter table public.semester_fee_payments
  add column if not exists includes_registration_fee boolean not null default false;
