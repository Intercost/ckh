-- migration_59_gallery.sql
-- School gallery: photos, marketing videos and external video links posted
-- by the owner (full-scope admin) and shown on the public gallery.html page.
--
--   * Public storage bucket "gallery" (public read). Writes are full-scope
--     admin only. Bucket limit is the Supabase free-plan 50 MB; images are
--     additionally capped at 5 MB client-side before upload.
--   * public.gallery_items holds one row per item. RLS: everyone (including
--     anonymous visitors) can SELECT only published AND consent-confirmed
--     rows; full-scope admins manage everything. A row can never be
--     published without consent_confirmed = true (check constraint).
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Run AFTER migration_43 (is_admin_scope) - order does not strictly matter.

-- ---------------------------------------------------------------------------
-- 1. Public storage bucket
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('gallery', 'gallery', true, 52428800,
        array['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'])
on conflict (id) do update
set public = true,
    file_size_limit = 52428800,
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'];

-- Public bucket: anyone can fetch objects through the public URL. These
-- policies keep the Storage API (list/upload) consistent with the bucket.
drop policy if exists "gallery_public_read" on storage.objects;
create policy "gallery_public_read" on storage.objects
  for select
  using (bucket_id = 'gallery');

drop policy if exists "gallery_admin_insert" on storage.objects;
create policy "gallery_admin_insert" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'gallery' and public.is_admin_scope(array['full']));

drop policy if exists "gallery_admin_update" on storage.objects;
create policy "gallery_admin_update" on storage.objects
  for update to authenticated
  using (bucket_id = 'gallery' and public.is_admin_scope(array['full']))
  with check (bucket_id = 'gallery' and public.is_admin_scope(array['full']));

drop policy if exists "gallery_admin_delete" on storage.objects;
create policy "gallery_admin_delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'gallery' and public.is_admin_scope(array['full']));

-- ---------------------------------------------------------------------------
-- 2. gallery_items table
-- ---------------------------------------------------------------------------
create table if not exists public.gallery_items (
  id               uuid primary key default gen_random_uuid(),
  kind             text not null check (kind in ('photo', 'video', 'link')),
  title            text not null,
  caption          text,
  storage_path     text,
  poster_path      text,
  external_url     text,
  sort_order       integer not null default 0,
  is_published     boolean not null default true,
  consent_confirmed boolean not null default false,
  created_by       uuid references public.profiles (id) on delete set null,
  created_at       timestamptz not null default now()
);

-- Safety: children appear in this media, so nothing goes live without the
-- guardian-permission confirmation. (is_published defaults to true, so an
-- insert must always set consent_confirmed deliberately.)
alter table public.gallery_items
  drop constraint if exists gallery_items_publish_needs_consent;
alter table public.gallery_items
  add constraint gallery_items_publish_needs_consent
  check (is_published = false or consent_confirmed = true);

create index if not exists idx_gallery_items_order
  on public.gallery_items (is_published, sort_order desc, created_at desc);

alter table public.gallery_items enable row level security;

-- Public read: only live, consent-confirmed rows. Applies to anon too.
drop policy if exists "gallery_items_public_read" on public.gallery_items;
create policy "gallery_items_public_read" on public.gallery_items
  for select
  using (is_published = true and consent_confirmed = true);

-- Owner only: full-scope admins see and manage every row (drafts included).
drop policy if exists "gallery_items_admin_all" on public.gallery_items;
create policy "gallery_items_admin_all" on public.gallery_items
  for all to authenticated
  using (public.is_admin_scope(array['full']))
  with check (public.is_admin_scope(array['full']));

-- Self-contained grants (Supabase default privileges normally cover this).
grant select on public.gallery_items to anon;
grant select, insert, update, delete on public.gallery_items to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Check
-- ---------------------------------------------------------------------------
select
  exists (select 1 from storage.buckets where id = 'gallery' and public) as gallery_bucket,
  exists (select 1 from information_schema.tables
          where table_schema = 'public' and table_name = 'gallery_items') as gallery_items_table;
