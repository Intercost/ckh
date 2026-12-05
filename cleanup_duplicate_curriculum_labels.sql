-- Merges the two small legacy curriculum groups into the full ones:
--   "Cambridge International"      (2 subjects)  -> "Cambridge"  (60 subjects)
--   "International Baccalaureate"  (1 subject)   -> "IB"         (33 subjects)
-- They come from the original schema.sql seed; the later seeds use "Cambridge" and "IB".
-- Subjects that already exist in the full group are merged into it (classes and teacher
-- applications are moved across, then the duplicate is removed); the rest are just relabelled.
-- If moving a class would clash with the same teacher's class on the full-group subject,
-- that legacy subject is left untouched and a NOTICE says so. Safe to re-run.

-- STEP 1 (read-only preview): run this on its own first if you want to see what will change.
-- select l.id, l.name, l.curriculum as legacy_label,
--        case when lower(trim(l.curriculum)) = 'cambridge international' then 'Cambridge' else 'IB' end as becomes,
--        exists (select 1 from public.cert_courses t where t.id <> l.id and lower(trim(t.name)) = lower(trim(l.name))
--          and lower(trim(coalesce(t.curriculum,''))) = case when lower(trim(l.curriculum)) = 'cambridge international' then 'cambridge' else 'ib' end) as duplicate_exists
-- from public.cert_courses l
-- where lower(trim(coalesce(l.curriculum,''))) in ('cambridge international','international baccalaureate');

-- STEP 2: the fix.
do $$
declare
  legacy record;
  keep_id uuid;
  new_label text;
  blocked boolean;
begin
  for legacy in
    select id, name, curriculum
    from public.cert_courses
    where lower(trim(coalesce(curriculum, ''))) in ('cambridge international', 'international baccalaureate')
  loop
    new_label := case
      when lower(trim(legacy.curriculum)) = 'cambridge international' then 'Cambridge'
      else 'IB'
    end;

    select id into keep_id
    from public.cert_courses
    where lower(trim(name)) = lower(trim(legacy.name))
      and lower(trim(coalesce(curriculum, ''))) = lower(new_label)
      and id <> legacy.id
    limit 1;

    if keep_id is null then
      -- No twin: just relabel (a trigger updates the linked classes too).
      update public.cert_courses set curriculum = new_label where id = legacy.id;
    else
      -- Twin exists: skip if the same teacher already has a class on the twin.
      select exists (
        select 1
        from public.courses c
        where c.vacancy_id = legacy.id
          and exists (
            select 1 from public.courses t
            where t.vacancy_id = keep_id and t.teacher_id is not distinct from c.teacher_id
          )
      ) into blocked;

      if blocked then
        raise notice 'Skipped "%" (%): a class for the same teacher already exists on the % subject. Merge it by hand.',
          legacy.name, legacy.curriculum, new_label;
      else
        update public.courses c
        set vacancy_id = keep_id, name = t.name, curriculum = t.curriculum
        from public.cert_courses t
        where t.id = keep_id and c.vacancy_id = legacy.id;

        update public.teacher_applications set cert_course_id = keep_id where cert_course_id = legacy.id;
        update public.teacher_applications
        set cert_course_ids = array_replace(cert_course_ids, legacy.id, keep_id)
        where legacy.id = any(cert_course_ids);

        delete from public.cert_courses where id = legacy.id;
      end if;
    end if;
  end loop;
end;
$$;

-- Result: there should be no "Cambridge International" or "International Baccalaureate" rows left.
select curriculum, count(*) as subjects
from public.cert_courses
group by curriculum
order by curriculum;