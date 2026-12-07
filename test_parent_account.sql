-- test_parent_account.sql
--
-- One-off: create a TEST parent account and link it to the test student
-- "Caleb Howard" so the Parent Portal can be reviewed.
--
-- Run ONCE in the Supabase SQL editor. The handle_new_user trigger turns
-- the auth.users insert into a profiles row automatically (role 'parent'
-- comes from raw_user_meta_data), then we link parent -> student.
--
-- EDIT the two values below before running:
--   v_email  - a unique login email for the test parent
--   v_pass   - the password you will sign in with
--
-- Safe to re-run: it exits early if the email already exists.

do $$
declare
  v_email    text := 'test.parent@ckhinternationalschool.com';
  v_pass     text := 'Ckh-Test-Parent-2026';
  v_name     text := 'Test Parent';
  v_student  uuid;
  v_parent   uuid := gen_random_uuid();
begin
  -- 1. Find Caleb Howard's student profile.
  select p.id into v_student
  from public.profiles p
  where p.role = 'student'
    and p.name ilike '%caleb%howard%'
  order by p.created_at
  limit 1;

  if v_student is null then
    raise exception 'No student profile matching "Caleb Howard" was found - check the name in profiles first.';
  end if;

  -- 2. Bail out if this login email is already taken.
  if exists (select 1 from auth.users where lower(email) = lower(v_email)) then
    raise notice 'A user with email % already exists - nothing to do.', v_email;
    return;
  end if;

  -- 3. Create the auth user. raw_user_meta_data.role='parent' makes the
  --    handle_new_user trigger create the profiles row as a parent.
  insert into auth.users (
    instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    created_at, updated_at,
    confirmation_token, recovery_token, email_change_token_new, email_change
  ) values (
    '00000000-0000-0000-0000-000000000000',
    v_parent,
    'authenticated', 'authenticated',
    v_email,
    crypt(v_pass, gen_salt('bf')),
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object('role', 'parent', 'name', v_name),
    now(), now(),
    '', '', '', ''
  );

  -- 4. GoTrue needs an identity row for email/password login.
  insert into auth.identities (
    id, user_id, provider_id, identity_data, provider,
    last_sign_in_at, created_at, updated_at
  ) values (
    gen_random_uuid(),
    v_parent,
    v_parent::text,
    jsonb_build_object('sub', v_parent::text, 'email', v_email),
    'email',
    now(), now(), now()
  );

  -- 5. Link the parent to Caleb.
  insert into public.parent_students (parent_id, student_id, relationship, is_primary)
  values (v_parent, v_student, 'guardian', true)
  on conflict (parent_id, student_id) do nothing;

  raise notice 'Test parent created: % / % linked to student %', v_email, v_pass, v_student;
end $$;

-- Verify:
select p.id, p.name, p.email, p.role
from public.profiles p
where p.email = 'test.parent@ckhinternationalschool.com';

select ps.parent_id, ps.student_id, s.name as student
from public.parent_students ps
join public.profiles s on s.id = ps.student_id
where ps.parent_id = (select id from public.profiles where email = 'test.parent@ckhinternationalschool.com');
