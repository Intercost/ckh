-- Profile photos (December 2026).
--
-- Every portal user (student, teacher, admin, parent) can add a display photo on their My Account
-- page. Without one, the school crest is shown as their picture.
--   * profiles.avatar_path points at the user's current photo.
--   * Photos live in a PRIVATE storage bucket called `avatars`, one folder per user
--     (<user id>/<random name>.jpg). The portal shows them through short-lived signed links.
--   * A user can add, replace and delete only their own photo; an admin can manage all of them.
--   * The page shrinks every photo to a 512 x 512 JPEG before uploading, so files stay small.
--
-- Run once in the Supabase SQL editor. Safe to run more than once.

alter table public.profiles
  add column if not exists avatar_path text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', false, 2097152, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
set public = false,
    file_size_limit = 2097152,
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

drop policy if exists "avatars_own_read" on storage.objects;
drop policy if exists "avatars_own_insert" on storage.objects;
drop policy if exists "avatars_own_update" on storage.objects;
drop policy if exists "avatars_own_delete" on storage.objects;
drop policy if exists "avatars_admin_all" on storage.objects;

create policy "avatars_own_read" on storage.objects
  for select to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "avatars_own_insert" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "avatars_own_update" on storage.objects
  for update to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "avatars_own_delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "avatars_admin_all" on storage.objects
  for all to authenticated
  using (bucket_id = 'avatars' and public.is_admin())
  with check (bucket_id = 'avatars' and public.is_admin());

-- Check: the column and the bucket exist.
select
  exists (select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'profiles' and column_name = 'avatar_path') as avatar_column,
  exists (select 1 from storage.buckets where id = 'avatars') as avatars_bucket;