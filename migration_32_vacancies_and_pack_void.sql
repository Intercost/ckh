-- ============================================================================
-- migration_32: teacher self-service vacancy applications + tuition pack voiding
--
-- 1. apply_for_vacancies(uuid[], text)  - a logged-in teacher applies for open
--    cert_courses vacancies in one teacher_applications row.
-- 2. my_vacancy_count()                 - how many open vacancies that teacher
--    could still apply for (drives the portal badge).
-- 3. void_tuition_lesson_package(uuid)  - admin voids a pack whose lessons
--    have not been used (status -> 'void', balance drops back).
--
-- Read access needed by the portals already exists and is NOT changed here:
--   - cert_courses_public_read        (schema.sql): everyone can read vacancies
--   - teacher_apps_select_own         (schema.sql): a teacher reads their own
--     teacher_applications rows where email = auth.jwt()->>'email'
-- Safe to re-run.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Why a teacher cannot (yet) apply for a vacancy. Returns NULL when they can.
-- ---------------------------------------------------------------------------
create or replace function public.teacher_vacancy_skip_reason(p_course_id uuid)
returns text
language plpgsql stable security definer set search_path = public
as $$
declare
  v_course public.cert_courses%rowtype;
  v_teacher public.profiles%rowtype;
  v_email text;
begin
  select * into v_teacher from public.profiles where id = auth.uid();
  if not found or v_teacher.role is distinct from 'teacher' then
    return 'not_a_teacher';
  end if;
  v_email := lower(coalesce(v_teacher.email, ''));

  select * into v_course from public.cert_courses where id = p_course_id;
  if not found then return 'not_found'; end if;
  if v_course.status is distinct from 'open' then return 'closed'; end if;

  -- Already teaches it: a class is linked to the vacancy, or a class with the
  -- same subject name under a matching curriculum label.
  if exists (
    select 1 from public.courses c
    where c.teacher_id = v_teacher.id
      and (c.vacancy_id = v_course.id
           or (lower(c.name) = lower(v_course.name)
               and public.learning_labels_match(c.curriculum, v_course.curriculum)))
  ) then
    return 'already_teaches';
  end if;

  -- The subject is on the teacher's profile and the name is not shared by a
  -- vacancy under a different curriculum (otherwise the pairing is ambiguous).
  if v_course.name = any (coalesce(v_teacher.subjects, '{}'))
     and not exists (
       select 1 from public.cert_courses other
       where lower(other.name) = lower(v_course.name)
         and other.id <> v_course.id
         and not public.learning_labels_match(other.curriculum, v_course.curriculum)
     )
  then
    return 'already_teaches';
  end if;

  -- Already applied (pending or in interview) for this vacancy.
  if exists (
    select 1 from public.teacher_applications ta
    where lower(coalesce(ta.email, '')) = v_email
      and ta.status in ('pending', 'interview')
      and (ta.cert_course_id = v_course.id or v_course.id = any (ta.cert_course_ids))
  ) then
    return 'already_applied';
  end if;

  return null;
end;
$$;

revoke all on function public.teacher_vacancy_skip_reason(uuid) from public;

-- ---------------------------------------------------------------------------
-- 2. How many open vacancies this teacher could still apply for.
-- ---------------------------------------------------------------------------
create or replace function public.my_vacancy_count()
returns integer
language plpgsql stable security definer set search_path = public
as $$
declare
  v_teacher public.profiles%rowtype;
  v_today_start timestamptz;
  v_apps_today integer;
begin
  select * into v_teacher from public.profiles where id = auth.uid();
  if not found or v_teacher.role is distinct from 'teacher' then
    return 0;
  end if;

  -- Same daily cap as apply_for_vacancies: once reached, nothing is appliable.
  v_today_start := ((now() at time zone 'Africa/Nairobi')::date)::timestamp at time zone 'Africa/Nairobi';
  select count(*) into v_apps_today
  from public.teacher_applications ta
  where lower(coalesce(ta.email, '')) = lower(coalesce(v_teacher.email, ''))
    and ta.submitted_at >= v_today_start;
  if v_apps_today >= 5 then return 0; end if;

  return (
    select count(*)::integer
    from public.cert_courses c
    where c.status = 'open'
      and public.teacher_vacancy_skip_reason(c.id) is null
  );
end;
$$;

revoke all on function public.my_vacancy_count() from public;
grant execute on function public.my_vacancy_count() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Apply for one or more open vacancies as a single application.
-- ---------------------------------------------------------------------------
create or replace function public.apply_for_vacancies(p_vacancy_ids uuid[], p_notes text)
returns table (reference text, created integer, skipped jsonb)
language plpgsql security definer set search_path = public
as $$
declare
  v_teacher public.profiles%rowtype;
  v_email text;
  v_today_start timestamptz;
  v_apps_today integer;
  v_remaining integer;
  v_id uuid;
  v_course public.cert_courses%rowtype;
  v_reason text;
  v_candidates uuid[] := '{}';
  v_ids uuid[];
  v_skipped jsonb := '[]'::jsonb;
  v_prev public.teacher_applications%rowtype;
  v_ref text;
  v_attempts integer;
  v_names text;
  v_curricula text;
begin
  select * into v_teacher from public.profiles where id = auth.uid();
  if not found or v_teacher.role is distinct from 'teacher' then
    raise exception 'Only teachers can apply for vacancies.';
  end if;
  v_email := lower(coalesce(v_teacher.email, ''));

  -- Rate limit: at most 5 applications per teacher per day (Nairobi date).
  v_today_start := ((now() at time zone 'Africa/Nairobi')::date)::timestamp at time zone 'Africa/Nairobi';
  select count(*) into v_apps_today
  from public.teacher_applications ta
  where lower(coalesce(ta.email, '')) = v_email
    and ta.submitted_at >= v_today_start;
  v_remaining := greatest(0, 5 - v_apps_today);

  -- Validate every requested vacancy; keep the appliable ones.
  select coalesce(array_agg(distinct x), '{}') into v_ids
  from unnest(coalesce(p_vacancy_ids, '{}')) as x;
  foreach v_id in array v_ids loop
    v_reason := public.teacher_vacancy_skip_reason(v_id);
    if v_reason is null then
      if coalesce(array_length(v_candidates, 1), 0) < v_remaining then
        v_candidates := v_candidates || v_id;
      else
        select * into v_course from public.cert_courses where id = v_id;
        v_skipped := v_skipped || jsonb_build_object('id', v_id, 'name', coalesce(v_course.name, 'Vacancy'), 'reason', 'daily_limit');
      end if;
    else
      select * into v_course from public.cert_courses where id = v_id;
      v_skipped := v_skipped || jsonb_build_object('id', v_id, 'name', coalesce(v_course.name, 'Vacancy'), 'reason', v_reason);
    end if;
  end loop;

  if coalesce(array_length(v_candidates, 1), 0) = 0 then
    reference := null;
    created := 0;
    skipped := v_skipped;
    return next;
    return;
  end if;

  -- Reuse TSC number, qualifications and documents from the teacher's most
  -- recent earlier application, when one exists.
  select * into v_prev
  from public.teacher_applications ta
  where lower(coalesce(ta.email, '')) = v_email
  order by ta.submitted_at desc
  limit 1;

  -- Same labelling the public apply-teacher form uses:
  -- cert_course_name = "Name (Curriculum)" joined with ", ".
  select string_agg(c.name || case when c.curriculum is not null and c.curriculum <> ''
                                   then ' (' || c.curriculum || ')' else '' end, ', '),
         (select string_agg(distinct c2.curriculum, ', ')
          from public.cert_courses c2
          where c2.id = any (v_candidates) and c2.curriculum is not null and c2.curriculum <> '')
  into v_names, v_curricula
  from public.cert_courses c
  where c.id = any (v_candidates);

  -- Unique JOB-#### reference.
  v_attempts := 0;
  loop
    v_attempts := v_attempts + 1;
    v_ref := 'JOB-' || lpad((floor(random() * 9000) + 1000)::int::text, 4, '0');
    exit when not exists (select 1 from public.teacher_applications where id = v_ref);
    if v_attempts > 50 then
      raise exception 'Could not generate a unique application reference. Please try again.';
    end if;
  end loop;

  insert into public.teacher_applications (
    id, name, email, phone,
    cert_course_id, cert_course_ids, cert_course_name, curriculum,
    qualifications, documents, tsc_number, notes, status
  ) values (
    v_ref,
    v_teacher.name,
    v_teacher.email,
    v_teacher.phone,
    v_candidates[1],
    v_candidates,
    v_names,
    v_curricula,
    coalesce(v_prev.qualifications, ''),
    coalesce(v_prev.documents, '[]'::jsonb),
    v_prev.tsc_number,
    nullif(btrim(coalesce(p_notes, '')), ''),
    'pending'
  );

  reference := v_ref;
  created := coalesce(array_length(v_candidates, 1), 0);
  skipped := v_skipped;
  return next;
end;
$$;

revoke all on function public.apply_for_vacancies(uuid[], text) from public;
grant execute on function public.apply_for_vacancies(uuid[], text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Tuition pack voiding (admin only). Refuses once any lesson was used.
-- ---------------------------------------------------------------------------
alter table public.tuition_lesson_packages
  add column if not exists voided_at timestamptz,
  add column if not exists voided_by uuid;

create or replace function public.void_tuition_lesson_package(p_package_id uuid)
returns setof public.tuition_lesson_packages
language plpgsql security definer set search_path = public
as $$
declare
  v_pack public.tuition_lesson_packages%rowtype;
begin
  if not public.is_admin() then
    raise exception 'Only administrators can void lesson packs.';
  end if;

  select * into v_pack from public.tuition_lesson_packages where id = p_package_id for update;
  if not found then
    raise exception 'Lesson pack not found.';
  end if;
  if v_pack.status = 'void' then
    raise exception 'This pack is already void.';
  end if;
  if exists (select 1 from public.tuition_lesson_uses u where u.package_id = p_package_id) then
    raise exception 'Lessons from this pack have already been used, so it cannot be voided.';
  end if;

  update public.tuition_lesson_packages
  set status = 'void', voided_at = now(), voided_by = auth.uid()
  where id = p_package_id
  returning * into v_pack;

  return next v_pack;
end;
$$;

revoke all on function public.void_tuition_lesson_package(uuid) from public;
grant execute on function public.void_tuition_lesson_package(uuid) to authenticated;
