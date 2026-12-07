-- Wait list for teacher applications: applicants kept for future openings.
-- It is a separate flag, so the status the applicant sees does not change.
alter table public.teacher_applications
  add column if not exists waitlisted_at timestamptz;

-- Any status change (invite, approve, reject, request info) takes the
-- applicant off the wait list.
create or replace function public.clear_teacher_waitlist()
returns trigger language plpgsql as $$
begin
  if new.status is distinct from old.status then
    new.waitlisted_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists teacher_application_clear_waitlist on public.teacher_applications;
create trigger teacher_application_clear_waitlist
  before update on public.teacher_applications
  for each row execute function public.clear_teacher_waitlist();
