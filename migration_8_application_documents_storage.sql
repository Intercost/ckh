-- migration_8_application_documents_storage.sql
-- Fixes: "CV / Resume upload failed: new row violates row-level security policy"
-- on apply-teacher.html. Applicants are not signed in (anon role), and the
-- 'applications' storage bucket had no policy letting them upload.
-- Run once in the Supabase SQL editor. Safe to re-run.

-- 1. The bucket must exist and stay PRIVATE (documents are viewed by admins
--    through signed URLs). Cap upload size at 10 MB.
insert into storage.buckets (id, name, public, file_size_limit)
values ('applications', 'applications', false, 10485760)
on conflict (id) do update set public = false, file_size_limit = 10485760;

-- 2. Applicants (not signed in, or signed in) may UPLOAD into the bucket.
--    INSERT only: they cannot list, read, overwrite or delete anything.
drop policy if exists "applications_applicant_upload" on storage.objects;
create policy "applications_applicant_upload"
on storage.objects for insert
to anon, authenticated
with check (bucket_id = 'applications');

-- 3. Admins can read / manage every application document.
drop policy if exists "applications_admin_all" on storage.objects;
create policy "applications_admin_all"
on storage.objects for all
to authenticated
using (bucket_id = 'applications' and public.is_admin())
with check (bucket_id = 'applications' and public.is_admin());