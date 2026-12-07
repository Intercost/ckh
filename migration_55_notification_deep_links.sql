-- migration_55_notification_deep_links.sql
--
-- Makes the CEO-related bell notifications open the exact place:
--   * "CEO shortlisted/declined/... <name>"  -> Teacher Management, on the matching
--     CEO filter chip, scrolled to that applicant      (teachers.html?ceo=..&focus=..)
--   * "New recommended applicant: <name>"    -> Recommended Applicants, scrolled to
--     that applicant                                   (recommended.html?status=pending&focus=..)
--
-- It (1) re-creates both notification triggers so NEW notifications carry the deep
-- link (this includes migration_52's team-wide CEO decision notice), and
-- (2) fixes the notifications that ALREADY exist, which were saved with the plain
-- page link and therefore opened the page without filtering or scrolling.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run after migration_48 (and it supersedes migration_52).

-- 1a. CEO decision -> the whole admissions team (people / full scope admins).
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

  insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
  select
    p.id,
    'ceo_decision',
    'CEO ' || v_label || ' ' || coalesce(v_name, 'an applicant'),
    coalesce(nullif(new.ceo_note, ''), 'Open Teacher Management to see the recommendation and CEO note.'),
    'teachers.html?ceo=' || new.ceo_status || '&focus=' || new.application_id,
    'ceo_dec_' || new.id::text || '_' || p.id::text || '_' || new.ceo_status || '_' || coalesce(new.decided_at::text, now()::text)
  from public.profiles p
  where p.role = 'admin'
    and coalesce(p.admin_scope, 'full') in ('people', 'full')
  on conflict (user_id, dedupe_key) do nothing;

  return new;
end;
$$;

-- 1b. New recommendation -> every CEO-scoped admin.
create or replace function public.notify_ceo_new_recommendation()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_name text;
begin
  select a.name into v_name from public.teacher_applications a where a.id = new.application_id;
  insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
  select p.id, 'ceo_recommendation',
         'New recommended applicant: ' || coalesce(v_name, new.application_id),
         'The admissions team recommended this applicant for your review.',
         'recommended.html?status=pending&focus=' || new.application_id,
         'ceo_rec_' || new.id::text
  from public.profiles p
  where p.role = 'admin' and p.admin_scope = 'ceo'
  on conflict (user_id, dedupe_key) do nothing;
  return new;
end;
$$;

-- 2a. Existing CEO decision notifications (dedupe_key = ceo_dec_<recommendation id>_...).
update public.notifications n
set href = 'teachers.html?ceo=' || r.ceo_status || '&focus=' || r.application_id
from public.teacher_application_recommendations r
where n.kind = 'ceo_decision'
  and split_part(n.dedupe_key, '_', 3) = r.id::text
  and n.href not like '%focus=%';

-- 2b. Existing "new recommended applicant" notifications (dedupe_key = ceo_rec_<id>).
update public.notifications n
set href = 'recommended.html?status=' || r.ceo_status || '&focus=' || r.application_id
from public.teacher_application_recommendations r
where n.kind = 'ceo_recommendation'
  and split_part(n.dedupe_key, '_', 3) = r.id::text
  and n.href not like '%focus=%';
