-- Seeds the American (US K-12) curriculum subjects as Open Vacancies.
-- Covers the usual US school programme: elementary and middle school core subjects, the four
-- high school core areas (English, mathematics, science, social studies), world languages,
-- health / PE, the arts, career and technical electives, and the College Board AP courses.
-- Sources: typical US state and district course catalogues (core subjects + electives) and the
-- College Board AP course list.
-- cert_courses has no key-stage column, so every subject applies to all key stages.
-- The curriculum label used is 'American' (the fee setup in db.js also recognises "American").
-- Safe to re-run: existing rows are reopened instead of duplicated.

do $$
declare
  subject record;
begin
  for subject in
    select * from (values
      -- Elementary school (Grades K-5)
      ('English Language Arts'),
      ('Reading and Phonics'),
      ('Handwriting and Spelling'),
      ('Mathematics'),
      ('Science'),
      ('Social Studies'),
      ('Art'),
      ('Music'),
      ('Physical Education'),
      ('Health'),
      ('Library and Digital Literacy'),
      -- Middle school (Grades 6-8)
      ('Pre-Algebra'),
      ('Algebra I'),
      ('Life Science'),
      ('Earth and Space Science'),
      ('Physical Science'),
      ('World Geography'),
      ('World History - Middle School'),
      ('U.S. History - Middle School'),
      ('Civics'),
      ('Computer Applications'),
      -- High school English (Grades 9-12)
      ('English 9'),
      ('English 10'),
      ('English 11 - American Literature'),
      ('English 12 - British and World Literature'),
      ('Creative Writing'),
      ('Journalism'),
      ('Speech and Debate'),
      ('Public Speaking'),
      ('English as a Second Language (ESL)'),
      -- High school mathematics
      ('Algebra II'),
      ('Geometry'),
      ('Pre-Calculus'),
      ('Trigonometry'),
      ('Calculus'),
      ('Statistics and Probability'),
      ('Financial Literacy'),
      -- High school science
      ('Biology'),
      ('Chemistry'),
      ('Physics'),
      ('Environmental Science'),
      ('Anatomy and Physiology'),
      ('Earth Science'),
      ('Astronomy'),
      ('Forensic Science'),
      -- High school social studies
      ('World History'),
      ('U.S. History'),
      ('U.S. Government'),
      ('Economics'),
      ('Psychology'),
      ('Sociology'),
      ('Human Geography'),
      -- World languages
      ('Spanish'),
      ('French'),
      ('German'),
      ('Mandarin Chinese'),
      ('Latin'),
      ('Arabic'),
      ('Swahili'),
      ('American Sign Language'),
      -- Health, PE and wellbeing
      ('Health and Wellness'),
      ('Personal Fitness'),
      ('Team Sports'),
      -- Visual and performing arts
      ('Visual Arts'),
      ('Drawing and Painting'),
      ('Photography'),
      ('Band'),
      ('Choir'),
      ('Orchestra'),
      ('Music Theory'),
      ('Drama and Theatre'),
      ('Dance'),
      ('Film and Media Production'),
      -- Technology, business and career electives
      ('Computer Science'),
      ('Computer Programming'),
      ('Web Design'),
      ('Robotics and Engineering'),
      ('Business and Entrepreneurship'),
      ('Accounting'),
      ('Marketing'),
      ('Personal Finance'),
      ('Family and Consumer Science'),
      ('Culinary Arts'),
      ('Agriculture Science'),
      ('Study Skills and College Readiness'),
      ('SAT / ACT Preparation'),
      -- Advanced Placement (AP) courses
      ('AP Art History'),
      ('AP Biology'),
      ('AP Calculus AB'),
      ('AP Calculus BC'),
      ('AP Chemistry'),
      ('AP Chinese Language and Culture'),
      ('AP Comparative Government and Politics'),
      ('AP Computer Science A'),
      ('AP Computer Science Principles'),
      ('AP English Language and Composition'),
      ('AP English Literature and Composition'),
      ('AP Environmental Science'),
      ('AP European History'),
      ('AP French Language and Culture'),
      ('AP German Language and Culture'),
      ('AP Human Geography'),
      ('AP Latin'),
      ('AP Macroeconomics'),
      ('AP Microeconomics'),
      ('AP Music Theory'),
      ('AP Physics 1'),
      ('AP Physics 2'),
      ('AP Physics C: Electricity and Magnetism'),
      ('AP Physics C: Mechanics'),
      ('AP Precalculus'),
      ('AP Psychology'),
      ('AP Research'),
      ('AP Seminar'),
      ('AP Spanish Language and Culture'),
      ('AP Spanish Literature and Culture'),
      ('AP Statistics'),
      ('AP Studio Art'),
      ('AP U.S. Government and Politics'),
      ('AP U.S. History'),
      ('AP World History: Modern')
    ) as s(name)
  loop
    update public.cert_courses
    set status = 'open'
    where lower(trim(name)) = lower(trim(subject.name))
      and lower(trim(coalesce(curriculum, ''))) = 'american';

    if not found then
      insert into public.cert_courses (name, curriculum, status)
      values (subject.name, 'American', 'open');
    end if;
  end loop;
end;
$$;

select count(*) as american_subjects
from public.cert_courses
where curriculum = 'American';
