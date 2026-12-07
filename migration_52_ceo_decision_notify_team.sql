-- migration_52_ceo_decision_notify_team.sql
--
-- When the CEO records a decision (shortlist / suggest interview / decline)
-- on a recommended teacher applicant, the WHOLE admissions team should hear
-- about it - not only the admin who happened to click Recommend.
--
-- migration_48's notify_recommender_ceo_decision() only wrote a bell
-- notification to teacher_application_recommendations.recommended_by. This
-- replaces it: every admin whose scope is 'people' or 'full' now gets the
-- notification (the 'full' scope already includes the owner). The original
-- recommender is covered automatically because they are a people admin.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_48.

create or replace function public.notify_recommender_ceo_decision()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_name text;
  v_label text;
begin
  if new.ceo_status is not distinct from old.ceo_status then
    return new;
  end if;

  select a.name into v_name from public.teacher_applications a where a.id = new.application_id;
  v_label := case new.ceo_status
    when 'shortlisted' then 'shortlisted'
    when 'interview'   then 'wants to suggest an interview'
    when 'declined'    then 'declined'
    else new.ceo_status
  end;

  -- One bell notification per admissions-team admin. Dedupe key includes the
  -- status and decision timestamp so a changed decision notifies again.
  insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
  select
    p.id,
    'ceo_decision',
    'CEO ' || v_label || ' ' || coalesce(v_name, 'an applicant'),
    coalesce(nullif(new.ceo_note, ''), 'Open Teacher Management to see the recommendation and CEO note.'),
    -- Deep link: opens Teacher Management on the matching CEO filter chip
    -- and scrolls to/highlights that applicant (admin/teachers.html?ceo=&focus=).
    'teachers.html?ceo=' || new.ceo_status || '&focus=' || new.application_id,
    'ceo_dec_' || new.id::text || '_' || p.id::text || '_' || new.ceo_status || '_' || coalesce(new.decided_at::text, now()::text)
  from public.profiles p
  where p.role = 'admin'
    and coalesce(p.admin_scope, 'full') in ('people', 'full')
  on conflict (user_id, dedupe_key) do nothing;

  return new;
end;
$$;
