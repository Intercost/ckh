-- migration_60_marketing_scope.sql
--
-- New admin scope 'marketing' for the school's marketing officer
-- (admin@ckhinternationalschool.com).
--
-- What 'marketing' gets:
--   * Dashboard, Gallery (full manage), Messages, Teacher Management
--     (VIEW-ONLY), My Account - enforced client-side in js/db.js
--     (ADMIN_SCOPE_PAGES) and server-side here.
--
-- What 'marketing' must NOT get (enforced below):
--   * finance / fees / payments tables
--   * passwords / credentials (the manage-teacher-account edge function
--     already rejects every scope except 'full'/'operations')
--   * admissions documents (applications storage bucket stays 'people')
--   * interview tables (already 'people'/'ceo' only since migration_56)
--   * recommendation rows (teacher_application_recommendations)
--   * any write on profiles or courses (Teacher Management is view-only)
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_59 (gallery). Do NOT edit old migrations.

-- ---------------------------------------------------------------------------
-- 1. Allow 'marketing' in profiles.admin_scope
-- ---------------------------------------------------------------------------
alter table public.profiles drop constraint if exists profiles_admin_scope_check;
alter table public.profiles
  add constraint profiles_admin_scope_check
  check (admin_scope in ('full', 'people', 'operations', 'ceo', 'marketing'));

-- ---------------------------------------------------------------------------
-- 2. Gallery: 'marketing' manages items exactly like the owner.
--    Public reads are unchanged (published AND consent_confirmed only).
-- ---------------------------------------------------------------------------
drop policy if exists "gallery_items_admin_all" on public.gallery_items;
create policy "gallery_items_admin_all" on public.gallery_items
  for all to authenticated
  using (public.is_admin_scope(array['full','marketing']))
  with check (public.is_admin_scope(array['full','marketing']));

drop policy if exists "gallery_admin_insert" on storage.objects;
create policy "gallery_admin_insert" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'gallery' and public.is_admin_scope(array['full','marketing']));

drop policy if exists "gallery_admin_update" on storage.objects;
create policy "gallery_admin_update" on storage.objects
  for update to authenticated
  using (bucket_id = 'gallery' and public.is_admin_scope(array['full','marketing']))
  with check (bucket_id = 'gallery' and public.is_admin_scope(array['full','marketing']));

drop policy if exists "gallery_admin_delete" on storage.objects;
create policy "gallery_admin_delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'gallery' and public.is_admin_scope(array['full','marketing']));

-- ---------------------------------------------------------------------------
-- 3. Exclude 'marketing' from sensitive tables.
--    Every statement below only narrows access FOR MARKETING: the allowed
--    set is exactly the scopes that could already reach the table before
--    ('full' is implicit in is_admin_scope), minus 'marketing'.
-- ---------------------------------------------------------------------------

-- 3a. CEO recommendations: was readable/updatable by ANY admin (is_admin()).
drop policy if exists "ta_rec_admin_select" on public.teacher_application_recommendations;
create policy "ta_rec_admin_select" on public.teacher_application_recommendations
  for select using (public.is_admin_scope(array['people','operations','ceo']));

drop policy if exists "ta_rec_admin_update" on public.teacher_application_recommendations;
create policy "ta_rec_admin_update" on public.teacher_application_recommendations
  for update using (public.is_admin_scope(array['people','operations','ceo']))
  with check (public.is_admin_scope(array['people','operations','ceo']));

-- 3b. Semester fee payments: SELECT was open to every admin.
drop policy if exists "semester_fees_admin_select" on public.semester_fee_payments;
create policy "semester_fees_admin_select" on public.semester_fee_payments
  for select using (public.is_admin_scope(array['people','operations','ceo']));

-- 3c. Student admissions: SELECT was open to every admin. Marketing has no
--     business reading applicant personal data; the dashboard counts it
--     needs come from teacher_applications instead.
drop policy if exists "admissions_admin_select" on public.admissions;
create policy "admissions_admin_select" on public.admissions
  for select using (public.is_admin_scope(array['people','operations','ceo']));

-- 3d. Tuition bookings (finance): admin read + admin write were is_admin().
drop policy if exists "tuition_bookings_read" on public.tuition_bookings;
create policy "tuition_bookings_read" on public.tuition_bookings
  for select using (
    public.is_admin_scope(array['people','operations','ceo'])
    or teacher_id = auth.uid()
    or student_id = auth.uid()
  );

drop policy if exists "tuition_bookings_admin_all" on public.tuition_bookings;
create policy "tuition_bookings_admin_all" on public.tuition_bookings
  for all using (public.is_admin_scope(array['people','operations','ceo']))
  with check (public.is_admin_scope(array['people','operations','ceo']));

-- 3e. Fee invoices: fees_read was is_staff() (admin OR teacher) or unlocked
--     student. Keep teachers + unlocked students; admins now need a
--     non-marketing scope.
drop policy if exists "fees_read" on public.fees;
create policy "fees_read" on public.fees
  for select using (
    public.is_admin_scope(array['people','operations','ceo'])
    or public.is_teacher()
    or public.student_portal_unlocked()
  );

-- 3f. Profiles WRITES (Teacher Management is view-only for marketing):
--     a marketing admin may still update their OWN row (account page) via
--     id = auth.uid(), but cannot touch anyone else's profile.
drop policy if exists "profiles_update" on public.profiles;
create policy "profiles_update" on public.profiles
  for update using (id = auth.uid() or public.is_admin_scope(array['people','operations','ceo']));

drop policy if exists "profiles_admin_insert" on public.profiles;
create policy "profiles_admin_insert" on public.profiles
  for insert with check (public.is_admin_scope(array['people','operations','ceo']));

drop policy if exists "profiles_admin_delete" on public.profiles;
create policy "profiles_admin_delete" on public.profiles
  for delete using (public.is_admin_scope(array['people','operations','ceo']));

-- 3g. Courses WRITES (course/teacher assignment is part of Teacher
--     Management - view-only for marketing). Reads stay is_staff()/admin so
--     the dashboard course count and course catalogues still work.
drop policy if exists "courses_write" on public.courses;
create policy "courses_write" on public.courses
  for insert with check (public.is_admin_scope(array['people','operations','ceo']));

drop policy if exists "courses_update" on public.courses;
create policy "courses_update" on public.courses
  for update
  using (public.is_admin_scope(array['people','operations','ceo']) or (public.is_teacher() and teacher_id = auth.uid()))
  with check (public.is_admin_scope(array['people','operations','ceo']) or (public.is_teacher() and teacher_id = auth.uid()));

drop policy if exists "courses_delete" on public.courses;
create policy "courses_delete" on public.courses
  for delete using (public.is_admin_scope(array['people','operations','ceo']));

-- ---------------------------------------------------------------------------
-- 4. What marketing CAN already read (no new policies needed - verified):
--    * teacher_applications SELECT: is_admin() + non-ceo clause -> marketing
--      reads every application (names, subjects, status) but the UPDATE
--      policy stays 'people'/'ceo' so they cannot act on them.
--    * profiles SELECT: is_staff() -> teachers/students lists for the
--      view-only Teacher Management page and dashboard counts.
--    * cert_courses / programmes: *_public_read policies (select true).
--    * courses SELECT: is_admin() branch still allows every admin.
--    * Messages: all messaging goes through security-definer RPCs gated by
--      is_admin() (migration_25/44) - 'marketing' gets exactly what
--      'operations' gets, nothing more. No direct table policies exist on
--      messages/message_recipients.
--    * interview_assessments: 'people'/'ceo' only since migration_56 -
--      marketing is already locked out.
--    * applications storage bucket: 'people' (+ CEO recommended read) -
--      marketing cannot read admission/teacher application documents.
--    * manage-teacher-account edge function: allows only 'full'/'operations'
--      scopes - marketing cannot create/reset/delete accounts or passwords.
--
--    Residual (pre-existing, unchanged for every scope): security-definer
--    RPCs that check bare is_admin() (e.g. tuition payment confirmation)
--    are callable by ANY admin scope, exactly as they already were for
--    'people'/'operations'/'ceo' before this migration.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 5. ATTACH THE MARKETING ACCOUNT (run manually AFTER creating the login in
--    Supabase Auth - Authentication > Users > Add user). Never put a
--    password in SQL. Insert-or-update covers both cases (profile row may
--    already exist from a signup trigger, or may not exist yet):
--
--    insert into public.profiles (id, role, name, email, admin_scope)
--    select u.id, 'admin', 'Marketing Officer', u.email, 'marketing'
--    from auth.users u
--    where lower(u.email) = 'admin@ckhinternationalschool.com'
--    on conflict (id) do update
--      set role = 'admin', admin_scope = 'marketing', name = 'Marketing Officer';
--
--    -- or, if the profile row already exists:
--    update public.profiles
--    set role = 'admin', admin_scope = 'marketing', name = 'Marketing Officer'
--    where lower(email) = 'admin@ckhinternationalschool.com';
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 6. VERIFICATION QUERIES (run in the SQL editor; each should return the
--    expected result). impersonate() needs the marketing user's id:
--
--    -- (a) marketing CANNOT read fee invoices:
--    --   select set_config('request.jwt.claims',
--    --     '{"sub":"<marketing-uid>","role":"authenticated"}', true);
--    --   then as that user:  select count(*) from public.fees;  -- expect 0 rows / permission denied
--    --   (RLS filters silently, so count = 0 is the pass condition)
--
--    -- (b) marketing CANNOT read semester fee payments:
--    --   select count(*) from public.semester_fee_payments;  -- expect 0
--
--    -- (c) marketing CANNOT read CEO recommendations:
--    --   select count(*) from public.teacher_application_recommendations;  -- expect 0
--
--    -- (d) marketing CANNOT update a teacher profile:
--    --   update public.profiles set name = name where id = '<some-teacher-id>';
--    --   -- expect: 0 rows affected (RLS silently filters)
--
--    -- (e) marketing CANNOT write courses:
--    --   insert into public.courses (name) values ('rls probe');  -- expect error/0 rows
--
--    -- (f) marketing CAN still do their job:
--    --   select count(*) from public.teacher_applications;   -- > 0
--    --   select count(*) from public.gallery_items;          -- published+consented only
--    --   select count(*) from public.profiles where role = 'teacher';  -- > 0
-- ---------------------------------------------------------------------------
