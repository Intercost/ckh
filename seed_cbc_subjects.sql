-- Seeds the Kenya CBC learning areas (Grade 1 to Grade 12) as Open Vacancies.
-- Sources: KICD rationalised learning areas (lower primary, upper primary, Junior School)
-- and the Senior School (Grade 10-12) pathway subject list.
-- cert_courses has no key-stage column, so every subject applies to all key stages.
-- Safe to re-run: existing rows are reopened instead of duplicated.

do $$
declare
  subject record;
begin
  for subject in
    select * from (values
      -- Lower primary (Grade 1-3)
      ('English Language Activities'),
      ('Kiswahili Language Activities'),
      ('Indigenous Language Activities'),
      ('Mathematical Activities'),
      ('Religious Education Activities'),
      ('Environmental Activities'),
      ('Creative Activities'),
      -- Upper primary (Grade 4-6) and Junior School (Grade 7-9)
      ('English'),
      ('Kiswahili'),
      ('Mathematics'),
      ('Religious Education (CRE/IRE/HRE)'),
      ('Social Studies'),
      ('Agriculture and Nutrition'),
      ('Creative Arts'),
      ('Science and Technology'),
      ('Integrated Science'),
      ('Pre-Technical Studies'),
      ('Creative Arts and Sports'),
      -- Senior School (Grade 10-12): compulsory
      ('Core Mathematics'),
      ('Essential Mathematics'),
      ('Community Service Learning'),
      ('Physical Education'),
      -- Senior School: STEM pathway
      ('Biology'),
      ('Chemistry'),
      ('Physics'),
      ('General Science'),
      ('Agriculture'),
      ('Computer Studies'),
      ('Home Science'),
      ('Aviation'),
      ('Building Construction'),
      ('Electricity'),
      ('Metalwork'),
      ('Power Mechanics'),
      ('Woodwork'),
      ('Media Technology'),
      ('Marine and Fisheries Technology'),
      -- Senior School: Arts and Sports Science pathway
      ('Sports and Recreation'),
      ('Music and Dance'),
      ('Theatre and Film'),
      ('Fine Arts'),
      -- Senior School: Social Sciences pathway
      ('Literature in English'),
      ('Indigenous Languages'),
      ('Fasihi ya Kiswahili'),
      ('Sign Language'),
      ('Arabic'),
      ('French'),
      ('German'),
      ('Mandarin Chinese'),
      ('Christian Religious Education'),
      ('Islamic Religious Education'),
      ('Hindu Religious Education'),
      ('Business Studies'),
      ('History and Citizenship'),
      ('Geography')
    ) as s(name)
  loop
    update public.cert_courses
    set status = 'open'
    where lower(trim(name)) = lower(trim(subject.name))
      and lower(trim(coalesce(curriculum, ''))) = 'competency-based education';

    if not found then
      insert into public.cert_courses (name, curriculum, status)
      values (subject.name, 'Competency-Based Education', 'open');
    end if;
  end loop;
end;
$$;

select count(*) as cbc_subjects
from public.cert_courses
where curriculum = 'Competency-Based Education';
