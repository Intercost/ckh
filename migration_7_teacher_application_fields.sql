-- Add the teacher application fields submitted by apply-teacher.html.
alter table teacher_applications
  add column if not exists dob date,
  add column if not exists gender text,
  add column if not exists nationality text,
  add column if not exists city text,
  add column if not exists highest_qualification text,
  add column if not exists institution text,
  add column if not exists field_of_study text,
  add column if not exists years_experience integer,
  add column if not exists available_start date,
  add column if not exists cover_letter text,
  add column if not exists reference_1 jsonb,
  add column if not exists reference_2 jsonb,
  add column if not exists documents jsonb not null default '[]';
