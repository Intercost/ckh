-- ===========================================================================
-- migration_67b_drop_broad_class_policy.sql
--
-- migration_67 tightens virtual_classes_student_read, but the table ALSO has
-- an older policy, "Anyone authenticated can view classes"
-- (using auth.role() = 'authenticated'), created outside the migrations.
-- Permissive policies are OR-ed, so that policy kept EVERY logged-in user
-- (every student, even with the portal locked) able to read EVERY live class,
-- which is exactly the leak migration_67 is meant to close.
--
-- Fix: drop it, and give admins an explicit read policy. Teachers keep
-- "Teachers can manage their own classes"; students keep
-- virtual_classes_student_read (migration_67). The edge functions use the
-- service role and are unaffected. No admin/parent page reads
-- virtual_classes directly.
--
-- Run right AFTER migration_67. Idempotent.
-- ===========================================================================

drop policy if exists "Anyone authenticated can view classes" on public.virtual_classes;

drop policy if exists "virtual_classes_admin_read" on public.virtual_classes;
create policy "virtual_classes_admin_read" on public.virtual_classes
  for select using (public.is_admin());
