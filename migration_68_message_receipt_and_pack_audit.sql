-- ===========================================================================
-- migration_68_message_receipt_and_pack_audit.sql
--
-- 1. my_sent() leaked the real recipient count for "School Office"
--    messages: a student/parent/teacher could see "2 recipients" (and infer
--    how many admins exist). recipient_count is now NULL for office
--    messages; recipient_names already returns 'School Office'. The UI
--    (js/messaging.js) shows "School team" instead of a number.
--
-- 2. void_tuition_lesson_package() already refuses packs with used lessons
--    and stamps voided_at/voided_by; it now ALSO writes a security_events
--    row so the void is in the same audit trail as other admin actions.
--
-- Idempotent. Run AFTER migration_67.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. my_sent: mask the recipient count for office messages
-- ---------------------------------------------------------------------------
create or replace function public.my_sent(p_limit integer default 100)
returns table (
  message_id uuid, scope text, audience text, course_name text, body text,
  created_at timestamptz, recipient_count integer, recipient_names text
)
language sql stable security definer set search_path = public as $$
  select m.id, m.scope, m.audience, c.name, m.body, m.created_at,
    case
      -- Never reveal how many admins receive office messages.
      when m.audience = 'office' then null
      else (select count(*)::integer from public.message_recipients r where r.message_id = m.id)
    end,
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
-- 2. void_tuition_lesson_package: add security_events audit entry
-- ---------------------------------------------------------------------------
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

  -- Audit trail (security_events, migration_61). _sec_log never raises.
  perform public._sec_log('tuition_pack_voided', jsonb_build_object(
    'package_id', v_pack.id,
    'student_id', v_pack.student_id,
    'amount', v_pack.amount,
    'academic_year_start', v_pack.academic_year_start,
    'semester', v_pack.semester));

  return next v_pack;
end;
$$;

revoke all on function public.void_tuition_lesson_package(uuid) from public;
grant execute on function public.void_tuition_lesson_package(uuid) to authenticated;
