-- Profile photos: let people see each other's photos (December 2026).
--
-- Follows migration_29_profile_photos.sql (run that first) and migration_25_messaging.sql.
-- Photos stay in the PRIVATE `avatars` bucket and are still shown through short-lived signed links.
-- What changes is WHO may be shown someone's photo. A signed-in user can see the photo of:
--   * themselves
--   * anyone they can message, or who can message them
--       (a teacher and their students, a student and their classmates, a parent and their child's
--        teachers, and the admin with everyone - the same rules as the Messages page)
--   * their own parents / children (a parent sees their child's photo, and the child sees theirs)
--   * everyone, if they are an admin
-- Anyone else's photo stays hidden and that person simply shows the school crest.
--
-- Run once in the Supabase SQL editor. Safe to run more than once.

-- 1. The single rule, used by both the storage policy and the lookup function below.
create or replace function public.can_see_avatar(p_owner uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select auth.uid() is not null and p_owner is not null and (
    p_owner = auth.uid()
    or public.is_admin()
    or public.message_can_reach(auth.uid(), p_owner)
    or public.message_can_reach(p_owner, auth.uid())
    or exists (
      select 1 from public.parent_students ps
      where (ps.parent_id = auth.uid() and ps.student_id = p_owner)
         or (ps.student_id = auth.uid() and ps.parent_id = p_owner)
    )
  );
$$;

-- 2. Storage: replace "own photo only" reading with "photos you are allowed to see".
--    (The folder name of every photo is the owner's user id.)
drop policy if exists "avatars_own_read" on storage.objects;
drop policy if exists "avatars_visible_read" on storage.objects;

create policy "avatars_visible_read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] ~ '^[0-9a-fA-F-]{36}$'
    and public.can_see_avatar(((storage.foldername(name))[1])::uuid)
  );

-- 3. Lookup used by the pages: for a list of people, return the photo path of each one you may see.
create or replace function public.visible_avatars(p_ids uuid[])
returns table (id uuid, avatar_path text)
language sql stable security definer set search_path = public as $$
  select p.id, p.avatar_path
  from public.profiles p
  where p.id = any(p_ids[1:300])
    and p.avatar_path is not null
    and public.can_see_avatar(p.id);
$$;

revoke all on function public.can_see_avatar(uuid) from public;
revoke all on function public.visible_avatars(uuid[]) from public;
grant execute on function public.can_see_avatar(uuid) to authenticated;
grant execute on function public.visible_avatars(uuid[]) to authenticated;

-- Check: both functions exist and the new read policy is in place.
select
  exists (select 1 from pg_proc where proname = 'can_see_avatar') as rule_function,
  exists (select 1 from pg_proc where proname = 'visible_avatars') as lookup_function,
  exists (select 1 from pg_policies where schemaname = 'storage' and policyname = 'avatars_visible_read') as read_policy;
