-- Seeds the listed Cambridge, Pearson Edexcel, and IB subjects as Open Vacancies.
-- Re-running this script does not create duplicates; matching closed rows are reopened.

do $$
declare
  subject record;
begin
  for subject in
    with cambridge_edexcel_subjects(name) as (
      values
        ('English - First Language'),
        ('English - Second Language'),
        ('English - US'),
        ('English - Core'),
        ('English as an Additional Language (EAL)'),
        ('Literature in English and World Literature'),
        ('Mathematics - Core'),
        ('Mathematics - Extended'),
        ('Mathematics - International'),
        ('Mathematics - US'),
        ('Mathematics - 9-1'),
        ('Additional Mathematics'),
        ('Statistics'),
        ('Biology'),
        ('Chemistry'),
        ('Physics'),
        ('Combined Science'),
        ('Co-ordinated Sciences'),
        ('Computer Science'),
        ('Information and Communication Technology (ICT)'),
        ('Environmental Management'),
        ('Marine Science'),
        ('Physical Science'),
        ('Agriculture'),
        ('History'),
        ('Geography'),
        ('Global Perspectives'),
        ('Economics'),
        ('Business Studies'),
        ('Accounting'),
        ('Sociology'),
        ('Psychology'),
        ('Religious Studies'),
        ('Islamiyat'),
        ('Pakistan Studies'),
        ('Arabic'),
        ('French'),
        ('German'),
        ('Spanish'),
        ('Chinese (Mandarin)'),
        ('Italian'),
        ('Japanese'),
        ('Hindi'),
        ('Urdu'),
        ('Portuguese'),
        ('Malay'),
        ('Swahili'),
        ('Turkish'),
        ('Vietnamese'),
        ('Latin'),
        ('Art and Design'),
        ('Music'),
        ('Drama'),
        ('Design and Technology'),
        ('Design and Textiles (AS and A Level)'),
        ('Enterprise'),
        ('Travel and Tourism'),
        ('Food and Nutrition'),
        ('Physical Education'),
        ('Media Studies')
    ),
    ib_subjects(name) as (
      values
        ('Language A: Literature'),
        ('Language A: Language and Literature'),
        ('Literature and Performance'),
        ('Language B'),
        ('Language ab initio'),
        ('Classical Languages (Latin and Classical Greek)'),
        ('Business Management'),
        ('Digital Society'),
        ('Economics'),
        ('Environmental Systems and Societies'),
        ('Geography'),
        ('Global Politics'),
        ('History'),
        ('Philosophy'),
        ('Psychology'),
        ('Social and Cultural Anthropology'),
        ('World Religions'),
        ('Biology'),
        ('Chemistry'),
        ('Computer Science'),
        ('Design Technology'),
        ('Physics'),
        ('Sports, Exercise and Health Science'),
        ('Mathematics: Analysis and Approaches'),
        ('Mathematics: Applications and Interpretation'),
        ('Dance'),
        ('Film'),
        ('Music'),
        ('Theatre'),
        ('Visual Arts'),
        ('Theory of Knowledge (TOK)'),
        ('Extended Essay (EE)'),
        ('Creativity, Activity, Service (CAS)')
    ),
    subjects(name, curriculum) as (
      select name, 'Cambridge' from cambridge_edexcel_subjects
      union all
      select name, 'Pearson Edexcel' from cambridge_edexcel_subjects
      union all
      select name, 'IB' from ib_subjects
    )
    select name, curriculum
    from subjects
    order by curriculum, name
  loop
    update public.cert_courses
    set status = 'open'
    where lower(trim(cert_courses.name)) = lower(trim(subject.name))
      and lower(trim(coalesce(cert_courses.curriculum, ''))) = lower(trim(subject.curriculum));

    if not found then
      insert into public.cert_courses (name, curriculum, status)
      values (subject.name, subject.curriculum, 'open');
    end if;
  end loop;
end;
$$;
