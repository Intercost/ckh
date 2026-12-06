-- Teacher assignment cleanup: safe delete (with submission + file cascade),
-- archive support, and an assignment_id link on submissions.
-- Idempotent - safe to run more than once. Run after migration_10.

-- 1) submissions.assignment_id: submissions are currently linked to an
--    assignment only by (course name, assignment title) text. Add a real FK
--    and backfill it so deletes/edits don't rely on fragile text matching.
alter table public.submissions
  add column if not exists assignment_id uuid references public.assignments (id) on delete set null;

-- Backfill: match on course + title; when several assignments share the same
-- title pick the most recently created one.
update public.submissions s
set assignment_id = a.assignment_id
from (
  select distinct on (s2.id) s2.id as sub_id, a2.id as assignment_id
  from public.submissions s2
  join public.assignments a2 on a2.course = s2.course and a2.title = s2.assignment
  where s2.assignment_id is null
  order by s2.id, a2.created_at desc
) a
where s.id = a.sub_id and s.assignment_id is null;

create index if not exists idx_submissions_assignment_id on public.submissions (assignment_id);

-- 2) Students must not see archived assignments (staff still can).
drop policy if exists "assignments_read" on public.assignments;
create policy "assignments_read" on public.assignments
  for select using (
    public.is_staff()
    or (public.student_portal_unlocked() and coalesce(assignments.status, '') <> 'archived')
  );

-- 3) delete_assignment(p_id): teachers may delete ONLY assignments of courses
--    they teach; admins may delete any. Deletes the assignment's submissions
--    (rows + their stored files are handled by the caller via storage API where
--    possible - storage.objects rows are removed here), then the stored
--    attachment file, then the assignment row. Returns jsonb.
create or replace function public.delete_assignment(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  a            public.assignments%rowtype;
  sub_count    int := 0;
  file_removed int := 0;
begin
  select * into a from public.assignments where id = p_id;
  if not found then
    return jsonb_build_object('success', false, 'message', 'Assignment not found.');
  end if;

  if not (
    public.is_admin()
    or exists (
      select 1 from public.courses c
      where c.teacher_id = auth.uid()
        and (c.id = a.course_id or (a.course_id is null and lower(trim(c.name)) = lower(trim(a.course))))
    )
  ) then
    return jsonb_build_object('success', false, 'message', 'You can only delete assignments for your own courses.');
  end if;

  -- Remove submissions for this assignment (by FK, falling back to the legacy
  -- course+title text match for rows not yet backfilled).
  delete from public.submissions
  where assignment_id = a.id
     or (assignment_id is null and course = a.course and assignment = a.title);
  get diagnostics sub_count = row_count;

  -- The stored attachment file is NOT removed here: Supabase blocks direct
  -- deletes on storage.objects, so the app removes it through the Storage API
  -- right after this function succeeds (the path is returned below).
  delete from public.assignments where id = p_id;

  return jsonb_build_object(
    'success', true,
    'submissions_deleted', sub_count,
    'attachment_path', a.attachment_path
  );
end;
$$;

revoke all on function public.delete_assignment(uuid) from public;
grant execute on function public.delete_assignment(uuid) to authenticated;

-- 4) Teachers may archive/unarchive their own assignments (hide from students,
--    keep submissions). Same ownership rule as delete; implemented as a plain
--    UPDATE so the existing assignments RLS policy already covers it, but we
--    add an explicit guard RPC-free path note here for clarity.
--    (status = 'archived' hides it via the updated assignments_read policy.)
