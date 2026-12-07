-- migration_44_student_messaging.sql
--
-- Messaging fixes (December 2026):
--
--  1. Students, parents and teachers can start a conversation with the
--     SCHOOL OFFICE. New RPC send_office_message(p_body) delivers ONE
--     message to every admin whose scope can actually read Messages
--     (admin_scope 'full' or 'operations' - 'people' admins never see the
--     Messages page, so they are not recipients). The message is stored
--     with audience = 'office' so my_sent() can label it "School Office"
--     and the 10-per-hour office rate limit can count it.
--
--  2. message_can_reach() changes:
--       * student/parent/teacher -> admin is allowed when the TARGET admin's
--         scope is 'full' or 'operations' (missing scope counts as 'full',
--         so nothing breaks before migration_43). The old "reply only"
--         rule for students is removed - they can now start the chat.
--       * student -> student is allowed when they share an enrolled class
--         (unchanged) OR when at least one teacher teaches BOTH of them
--         (course enrolments or booked tuition lessons). This is what lets
--         a tuition student see classmates-of-their-teacher, e.g. a
--         tuition student and a full-time student taught by the same
--         teacher even though they share no course_enrollments row.
--
--  3. message_contacts() is rewritten set-based: the student->student
--     "same teacher" rule is computed with CTEs instead of calling
--     message_can_reach() per profile, so it stays fast with hundreds of
--     students. 'people'-scope admins are hidden from every non-admin.
--     Contact detail for students stays name + grade only.
--
--  4. my_sent() labels office messages "School Office".
--
-- Nothing else changes: send_message, my_inbox, message_classes,
-- mark_messages_read, my_unread_count keep their signatures. messages and
-- message_recipients still have RLS enabled with no policies, so only the
-- sender and the recipients can ever read a message.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_43_admin_scopes.sql (the column/helpers are also
-- re-declared here defensively so this file works on its own).

-- ---------------------------------------------------------------------------
-- 0. Admin scope prerequisites (same definitions as migration_43; harmless
--    duplicates so this migration is safe even if 43 was skipped)
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column if not exists admin_scope text
  check (admin_scope in ('full', 'people', 'operations'));

update public.profiles
set admin_scope = 'full'
where role = 'admin' and admin_scope is null;

create or replace function public.admin_scope()
returns text
language sql stable security definer set search_path = public
as $$
  select p.admin_scope
  from public.profiles p
  where p.id = auth.uid() and p.role = 'admin';
$$;

create or replace function public.is_admin_scope(p_scopes text[])
returns boolean
language sql stable security definer set search_path = public
as $$
  select coalesce(public.admin_scope(), '') = 'full'
      or coalesce(public.admin_scope(), '') = any(coalesce(p_scopes, '{}'::text[]));
$$;

grant execute on function public.admin_scope() to anon, authenticated;
grant execute on function public.is_admin_scope(text[]) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. send_office_message: student/parent/teacher -> every office admin
-- ---------------------------------------------------------------------------
create or replace function public.send_office_message(p_body text)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  v_role public.user_role;
  v_body text := trim(coalesce(p_body, ''));
  v_ids uuid[] := '{}';
  v_msg uuid;
begin
  if v_me is null then raise exception 'Please sign in again.'; end if;
  select role into v_role from public.profiles where id = v_me;
  if v_role is null then raise exception 'Your profile could not be found.'; end if;
  if v_role not in ('student', 'parent', 'teacher') then
    raise exception 'Only students, parents and teachers can message the school office.';
  end if;
  if char_length(v_body) = 0 then raise exception 'Write a message first.'; end if;
  if char_length(v_body) > 4000 then raise exception 'That message is too long (4000 characters at most).'; end if;
  -- 10 office messages per hour per sender (reports count too - they use this).
  if (select count(*) from public.messages
      where sender_id = v_me and audience = 'office'
        and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'You have sent a lot of messages to the school office. Please wait a while before sending more.';
  end if;

  select coalesce(array_agg(p.id), '{}') into v_ids
  from public.profiles p
  where p.role = 'admin'
    and coalesce(p.admin_scope, 'full') in ('full', 'operations');

  if cardinality(v_ids) = 0 then
    raise exception 'The school office cannot be reached right now. Please try again later or contact the school directly.';
  end if;

  insert into public.messages (sender_id, scope, audience, body)
  values (v_me, 'direct', 'office', v_body)
  returning id into v_msg;

  insert into public.message_recipients (message_id, recipient_id)
  select v_msg, unnest(v_ids);

  return cardinality(v_ids);
end;
$$;

revoke all on function public.send_office_message(text) from public;
grant execute on function public.send_office_message(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. message_can_reach: office admins + same-teacher students
-- ---------------------------------------------------------------------------
create or replace function public.message_can_reach(p_from uuid, p_to uuid)
returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  v_from public.user_role;
  v_to public.user_role;
  v_to_scope text;
begin
  if p_from is null or p_to is null or p_from = p_to then return false; end if;
  select role into v_from from public.profiles where id = p_from;
  select role, coalesce(admin_scope, 'full') into v_to, v_to_scope
  from public.profiles where id = p_to;
  if v_from is null or v_to is null then return false; end if;

  if v_from = 'admin' then return true; end if;

  if v_from = 'teacher' then
    if v_to = 'admin' then return v_to_scope in ('full', 'operations'); end if;
    if v_to = 'student' then return public.msg_teacher_teaches(p_from, p_to); end if;
    if v_to = 'parent' then
      return exists (
        select 1 from public.parent_students ps
        where ps.parent_id = p_to and public.msg_teacher_teaches(p_from, ps.student_id)
      );
    end if;
    return false;
  end if;

  if v_from = 'parent' then
    if v_to = 'admin' then return v_to_scope in ('full', 'operations'); end if;
    if v_to = 'teacher' then
      return exists (
        select 1 from public.parent_students ps
        where ps.parent_id = p_from and public.msg_teacher_teaches(p_to, ps.student_id)
      );
    end if;
    return false;
  end if;

  if v_from = 'student' then
    if v_to = 'teacher' then return public.msg_teacher_teaches(p_to, p_from); end if;
    if v_to = 'student' then
      -- (a) classmates: a shared course_enrolments row
      if exists (
        select 1
        from public.course_enrollments a
        join public.course_enrollments b on b.course_id = a.course_id
        where a.student_id = p_from and b.student_id = p_to
      ) then return true; end if;
      -- (b) same teacher: one teacher teaches BOTH students, through enrolled
      --     classes or booked tuition lessons (covers tuition <-> full-time).
      return exists (
        with my_teachers as (
          select c.teacher_id as tid
          from public.course_enrollments e
          join public.courses c on c.id = e.course_id
          where e.student_id = p_from and c.teacher_id is not null
          union
          select b.teacher_id
          from public.tuition_bookings b
          where b.student_id = p_from and b.status = 'booked'
        ),
        their_students as (
          select e.student_id as sid
          from public.course_enrollments e
          join public.courses c on c.id = e.course_id
          where c.teacher_id in (select tid from my_teachers)
          union
          select b.student_id
          from public.tuition_bookings b
          where b.teacher_id in (select tid from my_teachers) and b.status = 'booked'
        )
        select 1 from their_students where sid = p_to
      );
    end if;
    if v_to = 'admin' then
      -- school office: only admins whose scope can read Messages
      return v_to_scope in ('full', 'operations');
    end if;
    return false;
  end if;

  return false;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. message_contacts: set-based, hides 'people' admins from non-admins
-- ---------------------------------------------------------------------------
create or replace function public.message_contacts()
returns table (id uuid, name text, role text, detail text)
language sql stable security definer set search_path = public as $$
  with me as (
    select p.id, p.role::text as my_role
    from public.profiles p
    where p.id = auth.uid()
  ),
  -- teachers who teach me (only used when I am a student)
  my_teachers as (
    select c.teacher_id as tid
    from public.course_enrollments e
    join public.courses c on c.id = e.course_id
    cross join me
    where e.student_id = me.id and c.teacher_id is not null
    union
    select b.teacher_id
    from public.tuition_bookings b
    cross join me
    where b.student_id = me.id and b.status = 'booked'
  ),
  -- students reachable through a shared class
  classmates as (
    select distinct b.student_id as sid
    from public.course_enrollments a
    join public.course_enrollments b on b.course_id = a.course_id
    cross join me
    where a.student_id = me.id and b.student_id <> me.id
  ),
  -- every student one of my teachers teaches (enrolments + booked lessons)
  teacher_students as (
    select e.student_id as sid
    from public.course_enrollments e
    join public.courses c on c.id = e.course_id
    where c.teacher_id in (select tid from my_teachers)
    union
    select b.student_id
    from public.tuition_bookings b
    where b.teacher_id in (select tid from my_teachers) and b.status = 'booked'
  ),
  reach as (
    -- admin -> everyone
    select p.id
    from public.profiles p, me
    where me.my_role = 'admin'
    union
    -- teacher -> office admins / own students / parents of own students
    select p.id
    from public.profiles p, me
    where me.my_role = 'teacher' and (
      (p.role::text = 'admin' and coalesce(p.admin_scope, 'full') in ('full', 'operations'))
      or (p.role::text = 'student' and public.msg_teacher_teaches(me.id, p.id))
      or (p.role::text = 'parent' and exists (
        select 1 from public.parent_students ps
        where ps.parent_id = p.id and public.msg_teacher_teaches(me.id, ps.student_id)))
    )
    union
    -- parent -> office admins / teachers of own children
    select p.id
    from public.profiles p, me
    where me.my_role = 'parent' and (
      (p.role::text = 'admin' and coalesce(p.admin_scope, 'full') in ('full', 'operations'))
      or (p.role::text = 'teacher' and exists (
        select 1 from public.parent_students ps
        where ps.parent_id = me.id and public.msg_teacher_teaches(p.id, ps.student_id)))
    )
    union
    -- student -> office admins / own teachers / classmates & same-teacher students
    select p.id
    from public.profiles p, me
    where me.my_role = 'student' and (
      (p.role::text = 'admin' and coalesce(p.admin_scope, 'full') in ('full', 'operations'))
      or (p.role::text = 'teacher' and p.id in (select tid from my_teachers))
      or (p.role::text = 'student'
          and (p.id in (select sid from classmates)
               or p.id in (select sid from teacher_students)))
    )
  )
  select p.id, p.name, p.role::text,
    case p.role::text
      when 'student' then coalesce(p.grade, '')
      when 'teacher' then coalesce((
        select string_agg(distinct c.name, ', ')
        from public.courses c where c.teacher_id = p.id), '')
      when 'parent' then coalesce((
        select 'Parent of ' || string_agg(s.name, ', ')
        from public.parent_students ps
        join public.profiles s on s.id = ps.student_id
        where ps.parent_id = p.id
          and (public.is_admin() or public.msg_teacher_teaches(auth.uid(), ps.student_id))
      ), 'Parent')
      else 'Administration'
    end as detail
  from public.profiles p
  join reach r on r.id = p.id
  where auth.uid() is not null
    and p.id <> auth.uid()
  order by p.role::text, p.name;
$$;

revoke all on function public.message_contacts() from public;
grant execute on function public.message_contacts() to authenticated;

-- ---------------------------------------------------------------------------
-- 4. my_sent: label office messages "School Office"
-- ---------------------------------------------------------------------------
create or replace function public.my_sent(p_limit integer default 100)
returns table (
  message_id uuid, scope text, audience text, course_name text, body text,
  created_at timestamptz, recipient_count integer, recipient_names text
)
language sql stable security definer set search_path = public as $$
  select m.id, m.scope, m.audience, c.name, m.body, m.created_at,
    (select count(*)::integer from public.message_recipients r where r.message_id = m.id),
    case
      when m.audience = 'office' then 'School Office'
      when m.scope = 'direct' then (
        select string_agg(p.name, ', ')
        from public.message_recipients r join public.profiles p on p.id = r.recipient_id
        where r.message_id = m.id
      )
    end
  from public.messages m
  left join public.courses c on c.id = m.course_id
  where m.sender_id = auth.uid()
  order by m.created_at desc
  limit least(coalesce(p_limit, 100), 300);
$$;

revoke all on function public.my_sent(integer) from public;
grant execute on function public.my_sent(integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Indexes for the new lookups (idempotent)
-- ---------------------------------------------------------------------------
create index if not exists idx_msg_enrollments_course
  on public.course_enrollments (course_id);
create index if not exists idx_msg_courses_teacher
  on public.courses (teacher_id);
create index if not exists idx_msg_bookings_teacher_booked
  on public.tuition_bookings (teacher_id) where status = 'booked';
create index if not exists idx_msg_office_rate
  on public.messages (sender_id, created_at) where audience = 'office';
