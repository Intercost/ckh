-- migration_54_ceo_scope_access.sql
--
-- The CEO's portal sections were widened (js/db.js ADMIN_SCOPE_PAGES): he now
-- owns Finance, Reports & Analytics, Password Retrieval, Messages and
-- Scheduled Interviews alongside Recommended Applicants. The menu is only
-- half the job - the database policies from migration_43 still limited him.
-- This migration gives the 'ceo' scope the same data access the 'operations'
-- scope has, plus what Scheduled Interviews needs:
--
--   1. Every 'operations'-scoped write policy now also allows 'ceo'
--      (fees, programme_fees, payment_settings, curriculum_term_fees,
--      tuition_session_rates, tuition_lesson_packages,
--      tuition_semester_balance_payments, tuition_demo_lessons and the
--      semester_fee_payments insert/update/delete policies). These are
--      'for all'/'for write' policies, so this grants read AND write.
--
--   2. teacher_applications: a 'ceo' admin may now also SELECT applications
--      whose status is 'interview' (needed for Scheduled Interviews), on top
--      of the recommended ones he could already see.
--
--   3. teacher_applications UPDATE: 'ceo' may update ONLY rows currently in
--      'interview' status - exactly what the Scheduled Interviews page does
--      (reschedule, approve, reject). He still cannot touch pending or
--      approved applications.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_53.

-- ---------------------------------------------------------------------------
-- 1. Operations-scoped tables: add 'ceo' alongside 'operations'
-- ---------------------------------------------------------------------------
drop policy if exists "fees_write" on public.fees;
create policy "fees_write" on public.fees
  for all using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));

drop policy if exists "programme_fees_write" on public.programme_fees;
create policy "programme_fees_write" on public.programme_fees
  for all using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));

drop policy if exists "payment_settings_write" on public.payment_settings;
create policy "payment_settings_write" on public.payment_settings
  for all using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));

drop policy if exists "curriculum_term_fees_admin_write" on public.curriculum_term_fees;
create policy "curriculum_term_fees_admin_write" on public.curriculum_term_fees
  for all using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));

drop policy if exists "tuition_session_rates_admin_write" on public.tuition_session_rates;
create policy "tuition_session_rates_admin_write" on public.tuition_session_rates
  for all using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));

drop policy if exists "tuition_packages_admin_all" on public.tuition_lesson_packages;
create policy "tuition_packages_admin_all" on public.tuition_lesson_packages
  for all using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));

drop policy if exists "tuition_semester_balances_admin_all" on public.tuition_semester_balance_payments;
create policy "tuition_semester_balances_admin_all" on public.tuition_semester_balance_payments
  for all using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));

drop policy if exists "tuition_demo_admin_all" on public.tuition_demo_lessons;
create policy "tuition_demo_admin_all" on public.tuition_demo_lessons
  for all using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));

-- semester_fee_payments: SELECT stays open to every admin; writes now allow ceo too.
drop policy if exists "semester_fees_admin_insert" on public.semester_fee_payments;
drop policy if exists "semester_fees_admin_update" on public.semester_fee_payments;
drop policy if exists "semester_fees_admin_delete" on public.semester_fee_payments;
create policy "semester_fees_admin_insert" on public.semester_fee_payments
  for insert with check (public.is_admin_scope(array['operations','ceo']));
create policy "semester_fees_admin_update" on public.semester_fee_payments
  for update using (public.is_admin_scope(array['operations','ceo'])) with check (public.is_admin_scope(array['operations','ceo']));
create policy "semester_fees_admin_delete" on public.semester_fee_payments
  for delete using (public.is_admin_scope(array['operations','ceo']));

-- ---------------------------------------------------------------------------
-- 2. CEO can read interview-stage applications (Scheduled Interviews page)
-- ---------------------------------------------------------------------------
drop policy if exists "teacher_apps_admin_select" on public.teacher_applications;
create policy "teacher_apps_admin_select" on public.teacher_applications
  for select using (
    public.is_admin()
    and (
      public.admin_scope() is distinct from 'ceo'
      or status = 'interview'
      or exists (
        select 1 from public.teacher_application_recommendations r
        where r.application_id = teacher_applications.id
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 3. CEO can update ONLY applications currently in 'interview' status
--    ('people' scope unchanged: full access to every application)
-- ---------------------------------------------------------------------------
drop policy if exists "teacher_apps_admin_update" on public.teacher_applications;
create policy "teacher_apps_admin_update" on public.teacher_applications
  for update
  using (
    public.is_admin_scope(array['people'])
    or (public.is_admin_scope(array['ceo']) and status = 'interview')
  )
  with check (
    public.is_admin_scope(array['people'])
    or public.is_admin_scope(array['ceo'])
  );
