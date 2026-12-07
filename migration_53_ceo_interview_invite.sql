-- migration_53_ceo_interview_invite.sql
--
-- Lets the CEO turn "Suggest interview" into a REAL scheduled interview:
--
--   * teacher_applications.status -> 'interview' with interview_at /
--     interview_details / interview_link, so the applicant appears on
--     admin/interviews.html (Scheduled interviews) like any normal invite.
--   * the recommendation row's ceo_status -> 'interview' in the same step.
--
-- Why an RPC: the teacher_apps_admin_update policy only allows the 'people'
-- scope to update teacher_applications, so the 'ceo' scope cannot do this
-- with a plain client update. This security-definer function does it, but
-- ONLY when the caller is a ceo/full admin AND a recommendation row exists
-- for that application - the CEO cannot touch applications that were never
-- recommended to him.
--
-- The invitation EMAIL is still sent from the browser (EmailJS,
-- sendInterviewInviteEmail in js/emailservice.js) right after this succeeds -
-- same as the normal admin "Invite for interview" flow.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_52.

create or replace function public.ceo_schedule_interview(
  p_application_id uuid,
  p_interview_at    timestamptz,
  p_details         text default '',
  p_meeting_link    text default null,
  p_note            text default null
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_app       public.teacher_applications%rowtype;
  v_details   text;
  v_has_link  boolean;
begin
  -- Only the CEO scope (or full admin) may do this.
  if not public.is_admin_scope(array['ceo']) then
    raise exception 'Only the CEO can schedule interviews for recommended applicants.';
  end if;

  -- The application must have been recommended to the CEO.
  if not exists (
    select 1 from public.teacher_application_recommendations r
    where r.application_id = p_application_id
  ) then
    raise exception 'This application was not recommended to the CEO.';
  end if;

  if p_interview_at is null or p_interview_at <= now() then
    raise exception 'Choose an interview date and time in the future.';
  end if;

  select * into v_app from public.teacher_applications where id = p_application_id;
  if not found then
    raise exception 'Application not found.';
  end if;

  v_details := coalesce(p_details, '');
  v_has_link := exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'teacher_applications' and column_name = 'interview_link'
  );

  if v_has_link then
    update public.teacher_applications
    set status = 'interview',
        interview_at = p_interview_at,
        interview_details = v_details,
        interview_link = nullif(btrim(coalesce(p_meeting_link, '')), ''),
        reviewed_at = now()
    where id = p_application_id;
  else
    -- migration_31 not run: keep the link inside interview_details, exactly
    -- like inviteTeacherApplicationToInterview() does client-side.
    if nullif(btrim(coalesce(p_meeting_link, '')), '') is not null then
      v_details := case when v_details <> ''
        then v_details || E'\nMeeting link: ' || btrim(p_meeting_link)
        else 'Meeting link: ' || btrim(p_meeting_link) end;
    end if;
    update public.teacher_applications
    set status = 'interview',
        interview_at = p_interview_at,
        interview_details = v_details,
        reviewed_at = now()
    where id = p_application_id;
  end if;

  -- Record the CEO decision on the recommendation row as well.
  update public.teacher_application_recommendations
  set ceo_status = 'interview',
      ceo_note = coalesce(nullif(btrim(coalesce(p_note, '')), ''), ceo_note),
      decided_by = auth.uid(),
      decided_at = now()
  where application_id = p_application_id;

  return jsonb_build_object('success', true, 'application_id', p_application_id);
end;
$$;

grant execute on function public.ceo_schedule_interview(uuid, timestamptz, text, text, text) to authenticated;
