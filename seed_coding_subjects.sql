-- Seeds the Coding programme: open teaching vacancies (cert_courses) plus a
-- visible "Coding Programme" row in programmes so applications can be matched
-- to it (fees can be added later by the admin - see note at the bottom).
--
-- cert_courses has no key-stage column, so every subject applies to all ages.
-- The curriculum label used is 'Coding'; levels for Coding applicants are
-- Beginner / Intermediate / Advanced (see teachingLevelsForCurriculum in db.js
-- and EASY_LEVEL_KIND in apply-student.html).
--
-- Safe to re-run: existing rows are reopened instead of duplicated.

do $$
declare
  subject record;
begin
  for subject in
    select * from (values
      ('Scratch and Block Coding'),
      ('Python Programming'),
      ('Web Development (HTML, CSS and JavaScript)'),
      ('Game Development'),
      ('App Development'),
      ('Robotics and Electronics'),
      ('Robotics & Coding'),
      ('Data and AI Basics'),
      ('Computer Science Fundamentals'),
      ('Cybersecurity Basics')
    ) as s(name)
  loop
    update public.cert_courses
    set status = 'open'
    where lower(trim(name)) = lower(trim(subject.name))
      and lower(trim(coalesce(curriculum, ''))) = 'coding';

    if not found then
      insert into public.cert_courses (name, curriculum, status)
      values (subject.name, 'Coding', 'open');
    end if;
  end loop;
end;
$$;

-- A visible programme row so Coding applications match a programme (and so the
-- homepage "Programmes open for admission" list shows it). Level is "All ages"
-- because Coding runs Beginner -> Advanced across childhood and teens.
-- vacancies is left at 0 on purpose: student vacancy counts are no longer
-- shown or enforced anywhere (see migration_33 notes / Round 3 cleanup).
insert into programmes (name, curriculum, level, vacancies, status, summary, description, how_to_apply, required_documents)
select 'Coding Programme', 'Coding', 'All ages', 0, 'open',
  'Hands-on coding for children and teens: block coding, Python, web development and more, from beginner to advanced.',
  'CKH teaches coding live online with qualified teachers. Learners start with Scratch and block coding, then progress through Python, web and game development, robotics, data and AI basics, computer science fundamentals and cybersecurity basics.',
  'Submit an admission application with the learner''s details and choose the Coding curriculum. Our admissions office will review and contact you within 3 working days.',
  array['Copy of learner''s birth certificate', 'Latest school report / transcript', 'Copy of parent/guardian national ID or passport']
where not exists (select 1 from programmes where lower(trim(name)) = 'coding programme');

select count(*) as coding_subjects
from public.cert_courses
where curriculum = 'Coding';
