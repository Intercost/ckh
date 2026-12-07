-- migration_48_ceo_applicant_recommendations.sql
--
-- "Recommend to CEO" rework (requested by the school):
--
--  The admissions team (admin 'people' scope, admin/teachers.html) used to
--  email the owner a summary when they clicked Recommend. Now the
--  recommendation is recorded in the portal instead:
--
--    teacher_application_recommendations
--      application_id  text  - teacher_applications.id (JOB-XXXX)
--      recommended_by  uuid  - the admin who sent it (profiles.id)
--      recommended_at  timestamptz
--      note            text  - optional admissions note the CEO reads
--      ceo_status      text  - pending | shortlisted | interview | declined
--      ceo_note        text  - the CEO's optional comment
--      decided_by/decided_at - who/when the CEO last changed ceo_status
--
--  A new admin scope 'ceo' is added to profiles.admin_scope. The CEO
--  (admin_scope='ceo', or 'full' = owner) gets a "Recommended Applicants"
--  page (admin/recommended.html) listing only recommended applications,
--  with the CV/documents and Shortlist / Interview / Decline actions.
--  His decision is stored on the recommendation row and is visible back
--  to the admissions team on teachers.html.
--
--  Access rules:
--    * recommendations: any admin may SELECT; only 'people'/'full' may
--      INSERT; UPDATE allowed for admins but a trigger blocks changes to
--      the ceo_* columns unless the caller is 'ceo' or 'full'.
--    * teacher_applications: 'ceo'-scoped admins may SELECT only rows
--      that have a recommendation (the existing is_admin() select policy
--      is narrowed for them; every other scope is unchanged).
--    * storage 'applications' bucket: 'ceo'/'full' may SELECT objects
--      whose path is teachers/<application_id>/... AND that application
--      has a recommendation. Writes stay 'people'-only.
--
--  Notifications (existing notifications table, read by the bell):
--    * INSERT -> every 'ceo'-scoped admin gets "New recommended applicant"
--    * ceo_status change -> the recommending admin gets the CEO's verdict
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_47.

-- ---------------------------------------------------------------------------
-- 1. New 'ceo' scope value
-- ---------------------------------------------------------------------------
alter table public.profiles drop constraint if exists profiles_admin_scope_check;
alter table public.profiles
  add constraint profiles_admin_scope_check
  check (admin_scope in ('full', 'people', 'operations', 'ceo'));

-- ---------------------------------------------------------------------------
-- 2. teacher_application_recommendations
-- ---------------------------------------------------------------------------
create table if not exists public.teacher_application_recommendations (
  id              uuid primary key default gen_random_uuid(),
  application_id  text not null unique
                  references public.teacher_applications (id) on delete cascade,
  recommended_by  uuid references public.profiles (id) on delete set null,
  recommended_at  timestamptz not null default now(),
  note            text,
  ceo_status      text not null default 'pending'
                  check (ceo_status in ('pending', 'shortlisted', 'interview', 'declined')),
  ceo_note        text,
  decided_by      uuid references public.profiles (id) on delete set null,
  decided_at      timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists idx_ta_rec_application on public.teacher_application_recommendations (application_id);
create index if not exists idx_ta_rec_ceo_status on public.teacher_application_recommendations (ceo_status)
  where ceo_status = 'pending';

alter table public.teacher_application_recommendations enable row level security;

-- Everyone signed in as admin can read recommendation rows (admissions sees
-- the CEO verdict; the CEO lists them). Applicants cannot - is_admin() only.
drop policy if exists "ta_rec_admin_select" on public.teacher_application_recommendations;
create policy "ta_rec_admin_select" on public.teacher_application_recommendations
  for select using (public.is_admin());

-- Only the admissions side ('people') and the owner ('full') may create a
-- recommendation. is_admin_scope() already returns true for 'full'.
drop policy if exists "ta_rec_people_insert" on public.teacher_application_recommendations;
create policy "ta_rec_people_insert" on public.teacher_application_recommendations
  for insert with check (public.is_admin_scope(array['people']));

-- Updates: any admin may touch the row (e.g. admissions editing their note),
-- but the trigger below rejects changes to the CEO decision columns unless
-- the caller is 'ceo' or 'full'.
drop policy if exists "ta_rec_admin_update" on public.teacher_application_recommendations;
create policy "ta_rec_admin_update" on public.teacher_application_recommendations
  for update using (public.is_admin()) with check (public.is_admin());

-- No DELETE policy: recommendations are a permanent record.

-- ---------------------------------------------------------------------------
-- 3. Guard: only 'ceo'/'full' may change the CEO decision columns
-- ---------------------------------------------------------------------------
create or replace function public.guard_teacher_app_rec_update()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if auth.uid() is null then
    return new; -- SQL editor / service role
  end if;
  if (new.ceo_status is distinct from old.ceo_status
      or new.ceo_note is distinct from old.ceo_note
      or new.decided_by is distinct from old.decided_by
      or new.decided_at is distinct from old.decided_at)
     and not public.is_admin_scope(array['ceo']) then
    raise exception 'Only the CEO or owner can change the CEO decision';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_ta_rec_guard on public.teacher_application_recommendations;
create trigger trg_ta_rec_guard
  before update on public.teacher_application_recommendations
  for each row execute procedure public.guard_teacher_app_rec_update();

-- ---------------------------------------------------------------------------
-- 4. CEO sees only recommended applications
--    is_admin() already limits this to admins; for 'ceo'-scoped admins we
--    additionally require a recommendation row to exist.
-- ---------------------------------------------------------------------------
drop policy if exists "teacher_apps_admin_select" on public.teacher_applications;
create policy "teacher_apps_admin_select" on public.teacher_applications
  for select using (
    public.is_admin()
    and (
      public.admin_scope() is distinct from 'ceo'
      or exists (
        select 1 from public.teacher_application_recommendations r
        where r.application_id = teacher_applications.id
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 5. Storage: 'ceo'/'full' may read documents of recommended applicants only.
--    Upload paths are teachers/<application_id>/<kind>/<file>.
-- ---------------------------------------------------------------------------
drop policy if exists "applications_ceo_recommended_read" on storage.objects;
create policy "applications_ceo_recommended_read"
on storage.objects for select
to authenticated
using (
  bucket_id = 'applications'
  and public.is_admin_scope(array['ceo'])
  and exists (
    select 1 from public.teacher_application_recommendations r
    where r.application_id = split_part(name, '/', 2)
  )
);

-- ---------------------------------------------------------------------------
-- 6. Bell notifications
-- ---------------------------------------------------------------------------

-- 6a. New recommendation -> every 'ceo'-scoped admin.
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
         'recommended.html',
         'ceo_rec_' || new.id::text
  from public.profiles p
  where p.role = 'admin' and p.admin_scope = 'ceo'
  on conflict (user_id, dedupe_key) do nothing;
  return new;
end;
$$;

drop trigger if exists trg_ta_rec_notify_ceo on public.teacher_application_recommendations;
create trigger trg_ta_rec_notify_ceo
  after insert on public.teacher_application_recommendations
  for each row execute procedure public.notify_ceo_new_recommendation();

-- 6b. CEO decision -> the admin who made the recommendation.
create or replace function public.notify_recommender_ceo_decision()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_name text;
begin
  if new.ceo_status is not distinct from old.ceo_status then
    return new;
  end if;
  if new.recommended_by is null then
    return new;
  end if;
  select a.name into v_name from public.teacher_applications a where a.id = new.application_id;
  insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
  values (
    new.recommended_by,
    'ceo_decision',
    'CEO reviewed ' || coalesce(v_name, new.application_id) || ': ' || new.ceo_status,
    coalesce(nullif(new.ceo_note, ''), 'Open Teacher Management to see the recommendation.'),
    'teachers.html',
    'ceo_dec_' || new.id::text || '_' || new.ceo_status || '_' || coalesce(new.decided_at::text, now()::text)
  )
  on conflict (user_id, dedupe_key) do nothing;
  return new;
end;
$$;

drop trigger if exists trg_ta_rec_notify_recommender on public.teacher_application_recommendations;
create trigger trg_ta_rec_notify_recommender
  after update of ceo_status on public.teacher_application_recommendations
  for each row execute procedure public.notify_recommender_ceo_decision();
