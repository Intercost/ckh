-- migration_43_admin_scopes.sql
--
-- Scoped admin accounts (requested by the school's director).
--
-- Three admin scopes, stored on profiles.admin_scope:
--   'full'        - owner / existing admins: everything (DEFAULT, nobody is
--                   locked out - every existing admin is backfilled to it)
--   'people'      - Admissions & Staff admin: Dashboard, Teacher Management,
--                   Admissions, Academics, Lesson Recordings, My Account
--   'operations'  - Finance & Operations admin: Dashboard, Finance,
--                   Reports & Analytics, Password Retrieval, Messages,
--                   Scheduled Interviews, My Account
--
-- is_admin() is deliberately LEFT UNCHANGED so all existing policies and
-- security-definer functions keep working for every admin. Scoping is
-- layered on top via is_admin_scope(text[]) and applied ONLY to the
-- sensitive tables each scope actually owns (see the policy section).
--
-- Client-side enforcement lives in js/db.js (ADMIN_SCOPE_PAGES +
-- requireAdminScope) - this migration is the database half.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Plain DDL + one plpgsql trigger function; parameter/column names are
-- prefixed (p_) to avoid ambiguity bugs.
-- Run AFTER migration_42 (order does not strictly matter).

-- ---------------------------------------------------------------------------
-- 1. Column + backfill
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column if not exists admin_scope text
  check (admin_scope in ('full', 'people', 'operations'));

update public.profiles
set admin_scope = 'full'
where role = 'admin' and admin_scope is null;

-- ---------------------------------------------------------------------------
-- 2. Scope helpers
--    admin_scope()        -> the caller's scope, or null for non-admins
--    is_admin_scope(text[]) -> true for 'full' admins, or when the caller's
--                            scope is one of the given scopes
-- ---------------------------------------------------------------------------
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

-- anon needs EXECUTE too: RLS policy expressions run as the querying user,
-- so a public application INSERT evaluates is_admin_scope() even though a
-- different policy is what actually allows the row. Both functions are
-- safe for anon - they only ever describe the caller's own scope.
grant execute on function public.admin_scope() to anon, authenticated;
grant execute on function public.is_admin_scope(text[]) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Privilege-escalation guard (extends the existing role trigger).
--    profiles_update lets a user edit their OWN row; without this, any
--    signed-in user could set role='admin' or admin_scope='full'.
--    Now BOTH columns may only be changed by a 'full' admin - or by the
--    SQL editor / service role, which have no JWT user (auth.uid() is
--    null). RLS still blocks anonymous callers from touching profiles at
--    all, so the null-uid bypass cannot be reached from the browser.
--    INSERT is guarded too: a scoped admin must not be able to create a
--    new 'full' admin profile through the API.
-- ---------------------------------------------------------------------------
create or replace function public.prevent_role_self_escalation()
returns trigger as $$
begin
  if auth.uid() is null then
    return new; -- SQL editor / service role / signup trigger
  end if;
  if tg_op = 'INSERT' then
    if (new.role = 'admin' or new.admin_scope is not null)
       and not public.is_admin_scope(array['full']) then
      raise exception 'Only a full admin can create an admin account';
    end if;
    return new;
  end if;
  if (new.role is distinct from old.role or new.admin_scope is distinct from old.admin_scope)
     and not public.is_admin_scope(array['full']) then
    raise exception 'Only a full admin can change a user''s role or admin scope';
  end if;
  return new;
end;
$$ language plpgsql security definer set search_path = public;

drop trigger if exists trg_prevent_role_self_escalation on public.profiles;
create trigger trg_prevent_role_self_escalation
  before insert or update on public.profiles
  for each row execute procedure public.prevent_role_self_escalation();

-- ---------------------------------------------------------------------------
-- 4. Policy scoping.
--    Convention:
--      * 'people'      -> admissions/teacher-application/cert-course/
--                         programme/timetable/academics/recordings writes
--      * 'operations'  -> fees/payments/invoices/payment-settings writes
--      * Tables BOTH scopes legitimately touch keep is_admin() (profiles,
--        courses, messages, notifications, bookings, parent links).
--      * admissions + teacher_applications + semester_fee_payments are
--        READ by both scopes (Finance lists applicants to confirm fees,
--        Scheduled Interviews reads applications) but WRITTEN by only one,
--        so their FOR ALL policies are split into a shared SELECT policy
--        and a single-scope write policy.
--    Every statement is DROP POLICY IF EXISTS + CREATE POLICY.
-- ---------------------------------------------------------------------------

-- ===== people scope: write =====

drop policy if exists "programmes_admin_write" on public.programmes;
create policy "programmes_admin_write" on public.programmes
  for all using (public.is_admin_scope(array['people'])) with check (public.is_admin_scope(array['people']));

drop policy if exists "cert_courses_admin_write" on public.cert_courses;
create policy "cert_courses_admin_write" on public.cert_courses
  for all using (public.is_admin_scope(array['people'])) with check (public.is_admin_scope(array['people']));

-- admissions: SELECT stays open to every admin (Finance & dashboard read it);
-- writes belong to the Admissions & Staff admin.
drop policy if exists "admissions_admin_all" on public.admissions;
drop policy if exists "admissions_admin_select" on public.admissions;
drop policy if exists "admissions_admin_insert" on public.admissions;
drop policy if exists "admissions_admin_update" on public.admissions;
drop policy if exists "admissions_admin_delete" on public.admissions;
create policy "admissions_admin_select" on public.admissions
  for select using (public.is_admin());
create policy "admissions_admin_insert" on public.admissions
  for insert with check (public.is_admin_scope(array['people']));
create policy "admissions_admin_update" on public.admissions
  for update using (public.is_admin_scope(array['people'])) with check (public.is_admin_scope(array['people']));
create policy "admissions_admin_delete" on public.admissions
  for delete using (public.is_admin_scope(array['people']));

-- teacher_applications: SELECT stays open to every admin (Scheduled
-- Interviews and the dashboard read it); writes belong to Teacher
-- Management (people).
drop policy if exists "teacher_apps_admin_all" on public.teacher_applications;
drop policy if exists "teacher_apps_admin_select" on public.teacher_applications;
drop policy if exists "teacher_apps_admin_insert" on public.teacher_applications;
drop policy if exists "teacher_apps_admin_update" on public.teacher_applications;
drop policy if exists "teacher_apps_admin_delete" on public.teacher_applications;
create policy "teacher_apps_admin_select" on public.teacher_applications
  for select using (public.is_admin());
create policy "teacher_apps_admin_insert" on public.teacher_applications
  for insert with check (public.is_admin_scope(array['people']));
create policy "teacher_apps_admin_update" on public.teacher_applications
  for update using (public.is_admin_scope(array['people'])) with check (public.is_admin_scope(array['people']));
create policy "teacher_apps_admin_delete" on public.teacher_applications
  for delete using (public.is_admin_scope(array['people']));

drop policy if exists "calendar_write" on public.academic_calendar;
create policy "calendar_write" on public.academic_calendar
  for all using (public.is_admin_scope(array['people'])) with check (public.is_admin_scope(array['people']));

drop policy if exists "timetable_write" on public.timetable;
create policy "timetable_write" on public.timetable
  for all using (public.is_admin_scope(array['people'])) with check (public.is_admin_scope(array['people']));

drop policy if exists "course_enrollments_admin_write" on public.course_enrollments;
create policy "course_enrollments_admin_write" on public.course_enrollments
  for all using (public.is_admin_scope(array['people'])) with check (public.is_admin_scope(array['people']));

drop policy if exists "teacher_availability_write" on public.teacher_availability;
create policy "teacher_availability_write" on public.teacher_availability
  for all using (public.is_admin_scope(array['people']) or (is_teacher() and teacher_id = auth.uid()))
  with check (public.is_admin_scope(array['people']) or (is_teacher() and teacher_id = auth.uid()));

-- Lesson recordings (admin side of the Recordings page).
drop policy if exists "class_recordings_admin_read" on public.class_recordings;
create policy "class_recordings_admin_read" on public.class_recordings
  for select using (public.is_admin_scope(array['people']));
drop policy if exists "class_recording_parts_admin_read" on public.class_recording_parts;
create policy "class_recording_parts_admin_read" on public.class_recording_parts
  for select using (public.is_admin_scope(array['people']));
drop policy if exists "class_recording_events_admin_read" on public.class_recording_events;
create policy "class_recording_events_admin_read" on public.class_recording_events
  for select using (public.is_admin_scope(array['people']));

-- lesson_recordings: same rule as migration_33, admin clause now scoped.
drop policy if exists "lesson_recordings_read" on public.lesson_recordings;
create policy "lesson_recordings_read" on public.lesson_recordings
  for select using (
    public.is_admin_scope(array['people'])
    or (public.is_teacher() and teacher_id = auth.uid())
    or (public.student_portal_unlocked() and public.student_can_view_recording(subject, grade))
  );

-- Application documents bucket (admission + teacher application files).
drop policy if exists "applications_admin_all" on storage.objects;
create policy "applications_admin_all"
on storage.objects for all
to authenticated
using (bucket_id = 'applications' and public.is_admin_scope(array['people']))
with check (bucket_id = 'applications' and public.is_admin_scope(array['people']));

-- ===== operations scope: write =====

drop policy if exists "fees_write" on public.fees;
create policy "fees_write" on public.fees
  for all using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));

drop policy if exists "programme_fees_write" on public.programme_fees;
create policy "programme_fees_write" on public.programme_fees
  for all using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));

drop policy if exists "payment_settings_write" on public.payment_settings;
create policy "payment_settings_write" on public.payment_settings
  for all using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));

drop policy if exists "curriculum_term_fees_admin_write" on public.curriculum_term_fees;
create policy "curriculum_term_fees_admin_write" on public.curriculum_term_fees
  for all using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));

drop policy if exists "tuition_session_rates_admin_write" on public.tuition_session_rates;
create policy "tuition_session_rates_admin_write" on public.tuition_session_rates
  for all using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));

drop policy if exists "tuition_packages_admin_all" on public.tuition_lesson_packages;
create policy "tuition_packages_admin_all" on public.tuition_lesson_packages
  for all using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));

drop policy if exists "tuition_semester_balances_admin_all" on public.tuition_semester_balance_payments;
create policy "tuition_semester_balances_admin_all" on public.tuition_semester_balance_payments
  for all using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));

drop policy if exists "tuition_demo_admin_all" on public.tuition_demo_lessons;
create policy "tuition_demo_admin_all" on public.tuition_demo_lessons
  for all using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));

-- semester_fee_payments: SELECT stays open to every admin (Academics,
-- Finance, Reports and both dashboards read it); writes belong to Finance.
drop policy if exists "semester_fees_admin_all" on public.semester_fee_payments;
drop policy if exists "semester_fees_admin_select" on public.semester_fee_payments;
drop policy if exists "semester_fees_admin_insert" on public.semester_fee_payments;
drop policy if exists "semester_fees_admin_update" on public.semester_fee_payments;
drop policy if exists "semester_fees_admin_delete" on public.semester_fee_payments;
create policy "semester_fees_admin_select" on public.semester_fee_payments
  for select using (public.is_admin());
create policy "semester_fees_admin_insert" on public.semester_fee_payments
  for insert with check (public.is_admin_scope(array['operations']));
create policy "semester_fees_admin_update" on public.semester_fee_payments
  for update using (public.is_admin_scope(array['operations'])) with check (public.is_admin_scope(array['operations']));
create policy "semester_fees_admin_delete" on public.semester_fee_payments
  for delete using (public.is_admin_scope(array['operations']));

-- ---------------------------------------------------------------------------
-- 5. Promote the two scoped admins (run manually AFTER creating their
--    auth users - or ask me to do it). 'full' remains the owner.
-- ---------------------------------------------------------------------------
-- update public.profiles set role = 'admin', admin_scope = 'people'      where email = 'admissions.admin@ckhinternationalschool.com';
-- update public.profiles set role = 'admin', admin_scope = 'operations'  where email = 'operations.admin@ckhinternationalschool.com';
