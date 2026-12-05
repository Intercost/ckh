-- Merges the two small legacy curriculum groups into the full ones:
--   "Cambridge International"      (2 subjects)  -> "Cambridge"  (60 subjects)
--   "International Baccalaureate"  (1 subject)   -> "IB"         (33 subjects)
-- These came from the original schema.sql seed; the later seed uses "Cambridge" and "IB".
-- If a legacy subject already exists in the full group, anything pointing at it
-- (classes, teacher applications) is moved to the full-group row and the duplicate is removed.
-- Otherwise the legacy subject is simply relabelled. Safe to re-run.

do $$
declare
  legacy record;
  target uuid;
  new_label text;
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

    select id into target
    from public.cert_courses
    where lower(trim(name)) = lower(trim(legacy.name))
      and lower(trim(coalesce(curriculum, ''))) = lower(new_label)
      and id <> legacy.id
    limit 1;

    if target is null then
      update public.cert_courses set curriculum = new_label where id = legacy.id;
    else
      update public.courses set vacancy_id = target where vacancy_id = legacy.id;
      update public.teacher_applications set cert_course_id = target where cert_course_id = legacy.id;
      update public.teacher_applications
      set cert_course_ids = array_replace(cert_course_ids, legacy.id, target)
      where legacy.id = any(cert_course_ids);
      delete from public.cert_courses where id = legacy.id;
    end if;
  end loop;
end;
$$;

select curriculum, count(*) as subjects
from public.cert_courses
group by curriculum
order by curriculum;
