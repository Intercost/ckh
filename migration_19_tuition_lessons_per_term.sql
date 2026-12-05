-- Works out "lessons per term" from the real timetable and fills curriculum_term_fees.lessons_per_term.
-- lessons per term = (weekly timetable lessons for that curriculum + key stage) x (weeks in the semester)
-- Five-lesson price shown to tuition students = term fee x 5 / lessons per term.
-- Run after migration_9 and migration_14. Safe to re-run: STEP 2 only fills rows that are still empty.

-- STEP 1 - PREVIEW (read-only). Run this first and check the numbers look right.
with sem as (
  select public.current_semester_year_start() as y,
         public.current_semester_fee_name()   as s
),
wk as (
  -- Calendar weeks in the current semester (Fall: 1 Sep-31 Jan, Spring: 1 Feb-30 Jun).
  -- If the school teaches fewer weeks (holidays, exams), replace the whole select with e.g.  select 14 as weeks
  select case when s = 'fall'
           then ceil(((make_date(y + 1, 1, 31) - make_date(y, 9, 1)) + 1) / 7.0)
           else ceil(((make_date(y + 1, 6, 30) - make_date(y + 1, 2, 1)) + 1) / 7.0)
         end::int as weeks
  from sem
),
weekly as (
  -- Weekly timetable slots per curriculum and grade, for the current semester.
  select k.curriculum_key, st.key_stage, lower(trim(c.grade)) as grade_label, count(*) as lessons_per_week
  from public.timetable t
  join public.courses c on c.id = t.course_id
  cross join sem
  cross join lateral (
    select case
      when lower(coalesce(c.curriculum, '')) ~ '\y(cbc|cbe)\y|competency' then 'cbc'
      when lower(coalesce(c.curriculum, '')) ~ 'international baccalaureate|\yib\y' then 'ib'
      when lower(coalesce(c.curriculum, '')) ~ 'american|\yus curriculum\y|\yusd\y' then 'american'
      when lower(coalesce(c.curriculum, '')) ~ 'pearson|edexcel' then 'pearson'
      when lower(coalesce(c.curriculum, '')) ~ 'cambridge|igcse' then 'cambridge'
    end as curriculum_key
  ) k
  cross join lateral (
    select coalesce(substring(c.grade from '(?i)(?:year|grade|class)\s*(\d{1,2})'),
                    substring(c.grade from '(\d{1,2})'))::int as yr
  ) g
  cross join lateral (
    select case
      when c.grade ~* '\yKS\s*[1-5]' then 'KS' || substring(c.grade from '(?i)\yKS\s*([1-5])')
      when g.yr between 1 and 2 then 'KS1'
      when g.yr between 3 and 6 then 'KS2'
      when g.yr between 7 and 9 then 'KS3'
      when g.yr between 10 and 11 then 'KS4'
      when g.yr between 12 and 13 then 'KS5'
    end as key_stage
  ) st
  where t.academic_year_start = sem.y
    and t.semester = sem.s
    and k.curriculum_key is not null
    and st.key_stage is not null
  group by k.curriculum_key, st.key_stage, lower(trim(c.grade))
),
per_stage as (
  -- One student attends one grade, so average the weekly lessons across the grades in a stage.
  select curriculum_key, key_stage,
         round(avg(lessons_per_week))::int as lessons_per_week,
         count(*) as grades_counted
  from weekly
  group by curriculum_key, key_stage
)
select f.curriculum_key, f.key_stage, f.term_fee_kes,
       p.grades_counted, p.lessons_per_week, wk.weeks,
       p.lessons_per_week * wk.weeks as proposed_lessons_per_term,
       round(f.term_fee_kes * 5 / nullif(p.lessons_per_week * wk.weeks, 0)) as five_lessons_kes,
       f.lessons_per_term as current_value
from public.curriculum_term_fees f
left join per_stage p using (curriculum_key, key_stage)
cross join wk
order by f.curriculum_key, f.key_stage;

-- STEP 2 - APPLY. Only fills rows where lessons_per_term is still empty and the timetable gave at least 5 lessons.
with sem as (
  select public.current_semester_year_start() as y,
         public.current_semester_fee_name()   as s
),
wk as (
  -- Calendar weeks in the current semester (Fall: 1 Sep-31 Jan, Spring: 1 Feb-30 Jun).
  -- If the school teaches fewer weeks (holidays, exams), replace the whole select with e.g.  select 14 as weeks
  select case when s = 'fall'
           then ceil(((make_date(y + 1, 1, 31) - make_date(y, 9, 1)) + 1) / 7.0)
           else ceil(((make_date(y + 1, 6, 30) - make_date(y + 1, 2, 1)) + 1) / 7.0)
         end::int as weeks
  from sem
),
weekly as (
  -- Weekly timetable slots per curriculum and grade, for the current semester.
  select k.curriculum_key, st.key_stage, lower(trim(c.grade)) as grade_label, count(*) as lessons_per_week
  from public.timetable t
  join public.courses c on c.id = t.course_id
  cross join sem
  cross join lateral (
    select case
      when lower(coalesce(c.curriculum, '')) ~ '\y(cbc|cbe)\y|competency' then 'cbc'
      when lower(coalesce(c.curriculum, '')) ~ 'international baccalaureate|\yib\y' then 'ib'
      when lower(coalesce(c.curriculum, '')) ~ 'american|\yus curriculum\y|\yusd\y' then 'american'
      when lower(coalesce(c.curriculum, '')) ~ 'pearson|edexcel' then 'pearson'
      when lower(coalesce(c.curriculum, '')) ~ 'cambridge|igcse' then 'cambridge'
    end as curriculum_key
  ) k
  cross join lateral (
    select coalesce(substring(c.grade from '(?i)(?:year|grade|class)\s*(\d{1,2})'),
                    substring(c.grade from '(\d{1,2})'))::int as yr
  ) g
  cross join lateral (
    select case
      when c.grade ~* '\yKS\s*[1-5]' then 'KS' || substring(c.grade from '(?i)\yKS\s*([1-5])')
      when g.yr between 1 and 2 then 'KS1'
      when g.yr between 3 and 6 then 'KS2'
      when g.yr between 7 and 9 then 'KS3'
      when g.yr between 10 and 11 then 'KS4'
      when g.yr between 12 and 13 then 'KS5'
    end as key_stage
  ) st
  where t.academic_year_start = sem.y
    and t.semester = sem.s
    and k.curriculum_key is not null
    and st.key_stage is not null
  group by k.curriculum_key, st.key_stage, lower(trim(c.grade))
),
per_stage as (
  -- One student attends one grade, so average the weekly lessons across the grades in a stage.
  select curriculum_key, key_stage,
         round(avg(lessons_per_week))::int as lessons_per_week,
         count(*) as grades_counted
  from weekly
  group by curriculum_key, key_stage
)
update public.curriculum_term_fees f
set lessons_per_term = p.lessons_per_week * wk.weeks,
    updated_at = now()
from per_stage p, wk
where f.curriculum_key = p.curriculum_key
  and f.key_stage = p.key_stage
  and f.lessons_per_term is null
  and p.lessons_per_week * wk.weeks >= 5;