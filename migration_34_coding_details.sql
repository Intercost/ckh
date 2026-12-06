-- Coding course details: confirmed per-term fees, one programme row per fee
-- line, and the extra teaching vacancy (Robotics & Coding).
--
-- IMPORTANT - fee math: the confirmed prices are PER TERM (per semester).
-- curriculum_term_fees.term_fee_kes holds the ANNUAL fee and each semester is
-- half of it (see migration_20), so every value below is 2 x the per-term price.
-- The admin can still edit all of these on admin/finance.html.
--
-- Safe to re-run (idempotent). Run after migration_33 and seed_coding_subjects.sql.

-- 1. curriculum_term_fees.key_stage must also allow the two Coding
--    sub-programmes that are not Beginner/Intermediate/Advanced.
alter table public.curriculum_term_fees
  drop constraint if exists curriculum_term_fees_key_stage_check;
alter table public.curriculum_term_fees
  add constraint curriculum_term_fees_key_stage_check
  check (key_stage in ('KS1','KS2','KS3','KS4','KS5','Beginner','Intermediate','Advanced','Robotics & Coding','Python Programming')) not valid;

-- 2. Confirmed Coding fees. term_fee_kes = ANNUAL (2 x per-term):
--    Beginner 6,000/term -> 12,000/yr; Intermediate 8,000 -> 16,000;
--    Advanced 10,000 -> 20,000; Robotics & Coding 12,000 -> 24,000;
--    Python Programming 12,000 -> 24,000. Deposit % kept at 50 like the
--    other curricula; the admin can change it on the Finance page.
insert into public.curriculum_term_fees (curriculum_key, key_stage, term_fee_kes, deposit_percent)
values
  ('coding', 'Beginner',          12000, 50),
  ('coding', 'Intermediate',      16000, 50),
  ('coding', 'Advanced',          20000, 50),
  ('coding', 'Robotics & Coding', 24000, 50),
  ('coding', 'Python Programming',24000, 50)
on conflict (curriculum_key, key_stage) do update
set term_fee_kes = excluded.term_fee_kes,
    deposit_percent = excluded.deposit_percent,
    updated_at = now();

-- 3. One admin-editable programme row per fee line so Coding applications can
--    be matched to the right programme (and the site lists them). Level holds
--    the age range. vacancies stays 0 - student vacancy counts are not used.
insert into programmes (name, curriculum, level, vacancies, status, summary, description, how_to_apply, required_documents)
select v.name, 'Coding', v.level, 0, 'open', v.summary, v.description, v.how_to_apply, v.docs
from (values
  ('Beginner Coding', 'Ages 6-9',
   'Block coding and Scratch for young learners - the perfect first step into programming.',
   'A gentle introduction to computers and programming for ages 6-9: how computers work, Scratch programming, animation and storytelling, and simple games. Taught live online by CKH teachers.',
   'Submit an admission application choosing the Coding curriculum and the Beginner level. Our admissions office will review and contact you within 3 working days.',
   array['Copy of learner''s birth certificate', 'Latest school report / transcript', 'Copy of parent/guardian national ID or passport']),
  ('Intermediate Coding', 'Ages 10-13',
   'Scratch advanced projects, HTML and CSS, web development basics and game development.',
   'For ages 10-13: advanced Scratch projects, HTML and CSS, web development basics and game development. Learners build real websites and games, taught live online by CKH teachers.',
   'Submit an admission application choosing the Coding curriculum and the Intermediate level. Our admissions office will review and contact you within 3 working days.',
   array['Copy of learner''s birth certificate', 'Latest school report / transcript', 'Copy of parent/guardian national ID or passport']),
  ('Advanced Coding', 'Ages 14-18',
   'Python programming, JavaScript, app development and AI fundamentals for teens.',
   'For ages 14-18: Python programming, JavaScript, app development and artificial intelligence fundamentals. Learners complete practical projects and earn a certificate of completion, taught live online by CKH teachers.',
   'Submit an admission application choosing the Coding curriculum and the Advanced level. Our admissions office will review and contact you within 3 working days.',
   array['Copy of learner''s birth certificate', 'Latest school report / transcript', 'Copy of parent/guardian national ID or passport']),
  ('Robotics & Coding', 'Ages 8-14',
   'Hands-on robotics and electronics combined with coding projects.',
   'Build and program robots and electronic projects while learning coding fundamentals. Practical, project-based lessons taught live online by CKH teachers.',
   'Submit an admission application and our admissions office will place the learner on the right Robotics & Coding plan. Taught live online by CKH teachers.',
   array['Copy of learner''s birth certificate', 'Latest school report / transcript', 'Copy of parent/guardian national ID or passport']),
  ('Python Programming', 'Ages 12-18',
   'A focused Python programme: syntax to real projects.',
   'A dedicated Python programming programme for ages 12-18, from first scripts to real applications. Taught live online by CKH teachers.',
   'Submit an admission application and our admissions office will place the learner on the Python Programming plan. Taught live online by CKH teachers.',
   array['Copy of learner''s birth certificate', 'Latest school report / transcript', 'Copy of parent/guardian national ID or passport'])
) as v(name, level, summary, description, how_to_apply, docs)
where not exists (
  select 1 from programmes p where lower(trim(p.name)) = lower(trim(v.name))
);

-- 4. Extra teaching vacancy so teachers can apply for the Robotics & Coding
--    programme specifically (Python Programming already exists as a subject).
update public.cert_courses
set status = 'open'
where lower(trim(name)) = 'robotics & coding'
  and lower(trim(coalesce(curriculum, ''))) = 'coding';

insert into public.cert_courses (name, curriculum, status)
select 'Robotics & Coding', 'Coding', 'open'
where not exists (
  select 1 from public.cert_courses
  where lower(trim(name)) = 'robotics & coding'
    and lower(trim(coalesce(curriculum, ''))) = 'coding'
);

-- Check: five Coding fee rows at the confirmed per-term prices (x2 = annual).
select key_stage, term_fee_kes as annual_kes, round(term_fee_kes / 2.0) as per_term_kes
from public.curriculum_term_fees
where curriculum_key = 'coding'
order by key_stage;
