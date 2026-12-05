-- Messaging: teachers, students, parents and admins can message each other, with the
-- permission rules enforced in the database (not just in the page).
--
--   Teacher : one student, one parent (of a student they teach), the admin;
--             or broadcast to a class / everyone they teach (students, parents or both).
--   Student : their teachers, classmates, or a whole class. (Can reply to an admin who wrote to them.)
--   Parent  : only the teachers of their own children, and the admin.
--   Admin   : anyone; or a whole class; or all students / parents / teachers / everyone.
--
-- Needs migration_22_parent_role.sql and migration_23_parent_portal.sql to have been run.
-- Safe to run more than once.

-- ---------------------------------------------------------------------
-- 1. Tables (reached only through the functions below)
-- ---------------------------------------------------------------------
create table if not exists public.messages (
  id          uuid primary key default gen_random_uuid(),
  sender_id   uuid not null references public.profiles (id) on delete cascade,
  scope       text not null check (scope in ('direct', 'class', 'broadcast')),
  course_id   uuid references public.courses (id) on delete set null,
  audience    text,
  body        text not null check (char_length(trim(body)) between 1 and 4000),
  created_at  timestamptz not null default now()
);
create index if not exists messages_sender on public.messages (sender_id, created_at desc);

create table if not exists public.message_recipients (
  message_id    uuid not null references public.messages (id) on delete cascade,
  recipient_id  uuid not null references public.profiles (id) on delete cascade,
  read_at       timestamptz,
  primary key (message_id, recipient_id)
);
create index if not exists message_recipients_inbox on public.message_recipients (recipient_id, read_at);

-- RLS on with NO policies: nobody can read or write these tables directly.
alter table public.messages enable row level security;
alter table public.message_recipients enable row level security;

-- ---------------------------------------------------------------------
-- 2. Who teaches whom / who can reach whom
-- ---------------------------------------------------------------------
create or replace function public.msg_students_of_teacher(p_teacher uuid)
returns table (student_id uuid)
language sql stable security definer set search_path = public as $$
  select e.student_id
  from public.course_enrollments e
  join public.courses c on c.id = e.course_id
  where c.teacher_id = p_teacher
  union
  select b.student_id
  from public.tuition_bookings b
  where b.teacher_id = p_teacher and b.status = 'booked';
$$;

create or replace function public.msg_teacher_teaches(p_teacher uuid, p_student uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.msg_students_of_teacher(p_teacher) s where s.student_id = p_student
  );
$$;

create or replace function public.message_can_reach(p_from uuid, p_to uuid)
returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  v_from public.user_role;
  v_to public.user_role;
begin
  if p_from is null or p_to is null or p_from = p_to then return false; end if;
  select role into v_from from public.profiles where id = p_from;
  select role into v_to from public.profiles where id = p_to;
  if v_from is null or v_to is null then return false; end if;

  if v_from = 'admin' then return true; end if;

  if v_from = 'teacher' then
    if v_to = 'admin' then return true; end if;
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
    if v_to = 'admin' then return true; end if;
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
      return exists (
        select 1
        from public.course_enrollments a
        join public.course_enrollments b on b.course_id = a.course_id
        where a.student_id = p_from and b.student_id = p_to
      );
    end if;
    if v_to = 'admin' then
      -- reply only: the admin has already written to this student directly
      return exists (
        select 1
        from public.messages m
        join public.message_recipients r on r.message_id = m.id
        where m.sender_id = p_to and r.recipient_id = p_from and m.scope = 'direct'
      );
    end if;
    return false;
  end if;

  return false;
end;
$$;

-- ---------------------------------------------------------------------
-- 3. Sending
-- ---------------------------------------------------------------------
create or replace function public.send_message(
  p_scope text,
  p_recipient uuid,
  p_course uuid,
  p_audience text,
  p_body text
)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  v_role public.user_role;
  v_body text := trim(coalesce(p_body, ''));
  v_aud text := coalesce(nullif(p_audience, ''), 'students');
  v_students uuid[] := '{}';
  v_parents uuid[] := '{}';
  v_ids uuid[] := '{}';
  v_msg uuid;
begin
  if v_me is null then raise exception 'Please sign in again.'; end if;
  select role into v_role from public.profiles where id = v_me;
  if v_role is null then raise exception 'Your profile could not be found.'; end if;
  if char_length(v_body) = 0 then raise exception 'Write a message first.'; end if;
  if char_length(v_body) > 4000 then raise exception 'That message is too long (4000 characters at most).'; end if;
  if (select count(*) from public.messages where sender_id = v_me and created_at > now() - interval '1 minute') >= 15 then
    raise exception 'You are sending messages too quickly. Please wait a minute.';
  end if;

  if p_scope = 'direct' then
    if p_recipient is null or not public.message_can_reach(v_me, p_recipient) then
      raise exception 'You are not allowed to message that person.';
    end if;
    v_ids := array[p_recipient];
    v_aud := null;

  elsif p_scope = 'class' then
    if p_course is null then raise exception 'Choose a class.'; end if;

    if v_role = 'student' then
      if not exists (select 1 from public.course_enrollments where student_id = v_me and course_id = p_course) then
        raise exception 'You are not in that class.';
      end if;
      select coalesce(array_agg(student_id), '{}') into v_ids
      from public.course_enrollments where course_id = p_course and student_id <> v_me;
      v_aud := 'students';

    elsif v_role in ('teacher', 'admin') then
      if v_aud not in ('students', 'parents', 'both') then raise exception 'Choose who should receive this.'; end if;
      if v_role = 'teacher' and not exists (select 1 from public.courses where id = p_course and teacher_id = v_me) then
        raise exception 'That is not one of your classes.';
      end if;
      select coalesce(array_agg(distinct student_id), '{}') into v_students
      from (
        select e.student_id from public.course_enrollments e where e.course_id = p_course
        union
        select b.student_id from public.tuition_bookings b where b.course_id = p_course and b.status = 'booked'
          and (v_role = 'admin' or b.teacher_id = v_me)
      ) s;
    else
      raise exception 'You are not allowed to message a class.';
    end if;

  elsif p_scope = 'broadcast' then
    p_course := null;
    if v_role = 'teacher' then
      if v_aud not in ('students', 'parents', 'both') then raise exception 'Choose who should receive this.'; end if;
      select coalesce(array_agg(distinct student_id), '{}') into v_students
      from public.msg_students_of_teacher(v_me);
    elsif v_role = 'admin' then
      if v_aud not in ('students', 'parents', 'teachers', 'everyone') then raise exception 'Choose who should receive this.'; end if;
      if v_aud = 'students' then
        select coalesce(array_agg(id), '{}') into v_ids from public.profiles where role = 'student';
      elsif v_aud = 'parents' then
        select coalesce(array_agg(id), '{}') into v_ids from public.profiles where role = 'parent';
      elsif v_aud = 'teachers' then
        select coalesce(array_agg(id), '{}') into v_ids from public.profiles where role = 'teacher';
      else
        select coalesce(array_agg(id), '{}') into v_ids from public.profiles;
      end if;
    else
      raise exception 'You are not allowed to send a broadcast.';
    end if;

  else
    raise exception 'Unknown message type.';
  end if;

  -- Teacher / admin class and teacher broadcast: expand students to parents when asked.
  if p_scope in ('class', 'broadcast') and v_role in ('teacher', 'admin')
     and not (p_scope = 'broadcast' and v_role = 'admin') then
    if v_aud in ('parents', 'both') then
      select coalesce(array_agg(distinct parent_id), '{}') into v_parents
      from public.parent_students where student_id = any(v_students);
    end if;
    v_ids := case v_aud
      when 'students' then v_students
      when 'parents' then v_parents
      else v_students || v_parents
    end;
  end if;

  select coalesce(array_agg(distinct p.id), '{}') into v_ids
  from public.profiles p where p.id = any(v_ids) and p.id <> v_me;

  if cardinality(v_ids) = 0 then
    raise exception 'There is nobody to send this to yet.';
  end if;

  insert into public.messages (sender_id, scope, course_id, audience, body)
  values (v_me, p_scope, p_course, v_aud, v_body)
  returning id into v_msg;

  insert into public.message_recipients (message_id, recipient_id)
  select v_msg, unnest(v_ids);

  return cardinality(v_ids);
end;
$$;

-- ---------------------------------------------------------------------
-- 4. What the pages read
-- ---------------------------------------------------------------------
-- People the signed-in user is allowed to message one-to-one.
create or replace function public.message_contacts()
returns table (id uuid, name text, role text, detail text)
language sql stable security definer set search_path = public as $$
  select p.id, p.name, p.role::text,
    case p.role::text
      when 'student' then coalesce(p.grade, '')
      when 'teacher' then coalesce((select string_agg(distinct c.name, ', ') from public.courses c where c.teacher_id = p.id), '')
      when 'parent' then coalesce((
        select 'Parent of ' || string_agg(s.name, ', ')
        from public.parent_students ps
        join public.profiles s on s.id = ps.student_id
        where ps.parent_id = p.id and (public.is_admin() or public.msg_teacher_teaches(auth.uid(), ps.student_id))
      ), 'Parent')
      else 'Administration'
    end as detail
  from public.profiles p
  where auth.uid() is not null
    and p.id <> auth.uid()
    and public.message_can_reach(auth.uid(), p.id)
  order by p.role::text, p.name;
$$;

-- Classes the signed-in user can send to as a group.
create or replace function public.message_classes()
returns table (id uuid, name text, detail text, students integer)
language sql stable security definer set search_path = public as $$
  select c.id, c.name,
    concat_ws(' - ', nullif(c.curriculum, ''), nullif(c.grade, ''),
      case when public.is_admin() then coalesce(t.name, c.teacher) end) as detail,
    (select count(*)::integer from public.course_enrollments e where e.course_id = c.id) as students
  from public.courses c
  left join public.profiles t on t.id = c.teacher_id
  where auth.uid() is not null and (
    public.is_admin()
    or (public.is_teacher() and c.teacher_id = auth.uid())
    or (public.current_role() = 'student' and exists (
      select 1 from public.course_enrollments e where e.course_id = c.id and e.student_id = auth.uid()))
  )
  order by c.name;
$$;

create or replace function public.my_inbox(p_limit integer default 100)
returns table (
  message_id uuid, sender_id uuid, sender_name text, sender_role text,
  scope text, audience text, course_name text, body text,
  created_at timestamptz, read_at timestamptz
)
language sql stable security definer set search_path = public as $$
  select m.id, m.sender_id, s.name, s.role::text, m.scope, m.audience, c.name, m.body, m.created_at, r.read_at
  from public.message_recipients r
  join public.messages m on m.id = r.message_id
  join public.profiles s on s.id = m.sender_id
  left join public.courses c on c.id = m.course_id
  where r.recipient_id = auth.uid()
  order by m.created_at desc
  limit least(coalesce(p_limit, 100), 300);
$$;

create or replace function public.my_sent(p_limit integer default 100)
returns table (
  message_id uuid, scope text, audience text, course_name text, body text,
  created_at timestamptz, recipient_count integer, recipient_names text
)
language sql stable security definer set search_path = public as $$
  select m.id, m.scope, m.audience, c.name, m.body, m.created_at,
    (select count(*)::integer from public.message_recipients r where r.message_id = m.id),
    case when m.scope = 'direct' then (
      select string_agg(p.name, ', ')
      from public.message_recipients r join public.profiles p on p.id = r.recipient_id
      where r.message_id = m.id
    ) end
  from public.messages m
  left join public.courses c on c.id = m.course_id
  where m.sender_id = auth.uid()
  order by m.created_at desc
  limit least(coalesce(p_limit, 100), 300);
$$;

create or replace function public.mark_messages_read(p_ids uuid[])
returns integer
language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  update public.message_recipients
  set read_at = now()
  where recipient_id = auth.uid() and message_id = any(p_ids) and read_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function public.my_unread_count()
returns integer
language sql stable security definer set search_path = public as $$
  select count(*)::integer from public.message_recipients
  where recipient_id = auth.uid() and read_at is null;
$$;

-- ---------------------------------------------------------------------
-- 5. Permissions: the pages call the functions; the helpers stay internal
-- ---------------------------------------------------------------------
revoke all on function public.msg_students_of_teacher(uuid) from public;
revoke all on function public.msg_teacher_teaches(uuid, uuid) from public;
revoke all on function public.message_can_reach(uuid, uuid) from public;
revoke all on function public.send_message(text, uuid, uuid, text, text) from public;
revoke all on function public.message_contacts() from public;
revoke all on function public.message_classes() from public;
revoke all on function public.my_inbox(integer) from public;
revoke all on function public.my_sent(integer) from public;
revoke all on function public.mark_messages_read(uuid[]) from public;
revoke all on function public.my_unread_count() from public;

grant execute on function public.send_message(text, uuid, uuid, text, text) to authenticated;
grant execute on function public.message_contacts() to authenticated;
grant execute on function public.message_classes() to authenticated;
grant execute on function public.my_inbox(integer) to authenticated;
grant execute on function public.my_sent(integer) to authenticated;
grant execute on function public.mark_messages_read(uuid[]) to authenticated;
grant execute on function public.my_unread_count() to authenticated;

-- ---------------------------------------------------------------------
-- 6. Old announcements: stop teacher-to-admin notes leaking to students and parents
-- ---------------------------------------------------------------------
drop policy if exists "announcements_read" on public.announcements;
create policy "announcements_read" on public.announcements for select using (
  public.is_staff()
  or (public.student_portal_unlocked() and coalesce(audience, 'all') not in ('admin', 'teachers', 'teacher', 'staff'))
);

drop policy if exists announcements_parent_read on public.announcements;
create policy announcements_parent_read on public.announcements for select using (
  public.is_parent() and coalesce(audience, 'all') not in ('admin', 'teachers', 'teacher', 'staff')
);