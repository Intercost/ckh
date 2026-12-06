-- migration_36_teacher_application_limits.sql
--
-- Server-side limit on teacher job applications: at most 2 curricula, and at
-- most 2 subjects within each curriculum. The apply-teacher.html form and
-- teacher/vacancies.html already enforce this in the browser; this trigger is
-- the part that cannot be bypassed.
--
-- It runs before every INSERT into teacher_applications, whether it comes from
-- the public application form (direct insert) or from apply_for_vacancies().
-- Admins are exempt. For a person who is already a teacher (matched on email)
-- the check also counts the subjects they already teach and the subjects on
-- their other pending / interview-stage applications, so the limit is a limit
-- on everything they hold, not just on one form.
--
-- Existing applications are not touched. Idempotent: safe to re-run.

-- Groups spellings of the same curriculum together (mirrors canonicalLearningLabel in js/db.js).
create or replace function public.curriculum_group_key(p_label text)
returns text
language sql immutable
as $$
  select case
    when nullif(btrim(coalesce(p_label, '')), '') is null then 'other'
    when lower(p_label) ~ 'competency' or lower(btrim(p_label)) in ('cbc', 'cbe') then 'cbc'
    when lower(p_label) ~ 'baccalaureate' or lower(btrim(p_label)) = 'ib' then 'ib'
    when lower(p_label) ~ '(edexcel|pearson)' then 'edexcel'
    when lower(p_label) ~ '(cambridge|igcse)' then 'cambridge'
    else coalesce(nullif(regexp_replace(lower(p_label), '[^a-z0-9]', '', 'g'), ''), 'other')
  end;
$$;

create or replace function public.enforce_teacher_application_limits()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  c_max_curricula constant integer := 2;
  c_max_per_curriculum constant integer := 2;
  v_email text := lower(btrim(coalesce(new.email, '')));
  v_teacher uuid;
  v_new uuid[];
  v_existing uuid[] := '{}';
  v_all uuid[];
  v_curricula integer;
  v_worst integer;
begin
  -- Admins may enter applications on someone's behalf without the limit.
  if public.is_admin() then
    return new;
  end if;

  select coalesce(array_agg(distinct s.t::uuid), '{}'::uuid[]) into v_new
  from (
    select unnest(coalesce(new.cert_course_ids::text[], '{}'::text[])) as t
    union
    select new.cert_course_id::text
  ) s
  where s.t is not null and s.t <> '';

  if coalesce(array_length(v_new, 1), 0) = 0 then
    return new;
  end if;

  if v_email <> '' then
    select p.id into v_teacher
    from public.profiles p
    where lower(p.email) = v_email and p.role = 'teacher'
    limit 1;

    select coalesce(array_agg(distinct e.vid), '{}'::uuid[]) into v_existing
    from (
      select c.vacancy_id as vid
      from public.courses c
      where v_teacher is not null and c.teacher_id = v_teacher and c.vacancy_id is not null
      union
      select u::uuid
      from public.teacher_applications ta,
           unnest(coalesce(ta.cert_course_ids::text[], '{}'::text[])) u
      where lower(btrim(coalesce(ta.email, ''))) = v_email
        and ta.status in ('pending', 'interview')
        and u <> ''
    ) e;
  end if;

  select coalesce(array_agg(distinct x), '{}'::uuid[]) into v_all
  from unnest(v_new || v_existing) x;

  select count(*), coalesce(max(g.n), 0) into v_curricula, v_worst
  from (
    select a.k, count(*) as n
    from (
      select public.curriculum_group_key(cc.curriculum) as k
      from public.cert_courses cc
      where cc.id = any (v_all)
    ) a
    group by a.k
  ) g;

  if v_curricula > c_max_curricula then
    raise exception 'You can apply within a maximum of % curricula. This counts subjects you already teach or have applied for.', c_max_curricula;
  end if;
  if v_worst > c_max_per_curriculum then
    raise exception 'You can have a maximum of % subjects in each curriculum. This counts subjects you already teach or have applied for.', c_max_per_curriculum;
  end if;

  return new;
end;
$$;

drop trigger if exists teacher_application_limits on public.teacher_applications;
create trigger teacher_application_limits
  before insert on public.teacher_applications
  for each row execute function public.enforce_teacher_application_limits();
