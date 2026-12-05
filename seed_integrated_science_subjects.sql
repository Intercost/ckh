-- Adds three Integrated Science subjects as Open Vacancies (Subjects & open vacancies in Admin > Academics).
-- They sit under Integrated Science (Competency-Based Education) and apply to ALL key stages,
-- because cert_courses has no key-stage column and classes are matched by curriculum.
-- Safe to re-run: existing rows are reopened instead of duplicated.

do $$
declare
  subject record;
begin
  for subject in
    select * from (values
      ('Integrated Science: E-Lab Simulation',            'Competency-Based Education'),
      ('Integrated Science: Music Instruments',           'Competency-Based Education'),
      ('Integrated Science: Instant Feedback AI Integration', 'Competency-Based Education')
    ) as s(name, curriculum)
  loop
    update public.cert_courses
    set status = 'open'
    where lower(trim(name)) = lower(trim(subject.name))
      and lower(trim(coalesce(curriculum, ''))) = lower(trim(subject.curriculum));

    if not found then
      insert into public.cert_courses (name, curriculum, status)
      values (subject.name, subject.curriculum, 'open');
    end if;
  end loop;
end;
$$;

-- Check the result:
select name, curriculum, status
from public.cert_courses
where name like 'Integrated Science%'
order by name;
