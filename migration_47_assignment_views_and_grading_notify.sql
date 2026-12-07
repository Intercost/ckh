-- migration_47_assignment_views_and_grading_notify.sql
--
-- Two independent additions, both idempotent (safe to re-run top to bottom):
--
--  1. assignment_views: per-student "seen" markers for assignments. The
--     student Assignments page shows a NEW badge only until the student has
--     opened the assignment; this table makes that survive refreshes and
--     sync across devices (localStorage remains an instant cache only).
--     RLS: a student can select/insert only their own rows.
--
--  2. Grading notifications: when a submission becomes 'graded' (or the
--     grade/feedback changes while graded), the student gets a row in the
--     existing notifications table (read by the bell via
--     getPortalNotificationItems in js/db.js). dedupe_key contains the
--     submission id plus a hash of grade+feedback+status, so re-grading
--     notifies once per distinct grade/feedback and retries never double.
--     Includes a 14-day backfill for already-graded submissions.
--
-- DO blocks end with `end;` inside the dollar quotes (migration_45's
-- missing semicolon is not repeated here) and every boolean test uses
-- explicit IS [NOT] DISTINCT FROM / NULL checks - no `not <text>`.

-- ---------------------------------------------------------------------------
-- 1. assignment_views
-- ---------------------------------------------------------------------------
create table if not exists public.assignment_views (
  assignment_id uuid not null,
  student_id    uuid not null references public.profiles (id) on delete cascade,
  seen_at       timestamptz not null default now(),
  primary key (assignment_id, student_id)
);
create index if not exists idx_assignment_views_student
  on public.assignment_views (student_id);

alter table public.assignment_views enable row level security;

-- Students read only their own seen-markers.
drop policy if exists "assignment_views_own_select" on public.assignment_views;
create policy "assignment_views_own_select" on public.assignment_views
  for select to authenticated
  using (student_id = auth.uid());

-- Students may add their own seen-markers (insert ... on conflict do
-- nothing via PostgREST upsert ignoreDuplicates needs INSERT only).
drop policy if exists "assignment_views_own_insert" on public.assignment_views;
create policy "assignment_views_own_insert" on public.assignment_views
  for insert to authenticated
  with check (student_id = auth.uid());

-- ---------------------------------------------------------------------------
-- 2. Dedupe-key helper shared by the trigger and the backfill
-- ---------------------------------------------------------------------------
create or replace function public.submission_grade_dedupe(
  p_submission_id uuid,
  p_grade numeric,
  p_feedback text,
  p_status text
)
returns text
language sql immutable
set search_path = public
as $$
  select 'submission-graded-' || p_submission_id || '-' ||
         md5(coalesce(p_grade::text, '') || '|' ||
             coalesce(p_feedback, '') || '|' ||
             coalesce(p_status, ''));
$$;

revoke all on function public.submission_grade_dedupe(uuid, numeric, text, text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Trigger function: notify the student when work is graded / re-graded
-- ---------------------------------------------------------------------------
create or replace function public.notify_submission_graded()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_assignment public.assignments%rowtype;
  v_grade_text text;
  v_feedback text;
  v_detail text;
begin
  -- Only graded submissions notify, and only when something the student
  -- cares about changed: status -> graded, or grade/feedback edited while
  -- already graded. An UPDATE that touches none of these is ignored (the
  -- trigger column list already limits firing to status/grade/feedback).
  if coalesce(new.status, '') <> 'graded' or new.student_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and old.status = 'graded'
     and old.grade is not distinct from new.grade
     and old.feedback is not distinct from new.feedback then
    return new;
  end if;

  -- Resolve the assignment for the title (FK first, legacy text fallback -
  -- same resolution order as notify_submission_received in migration_46).
  if new.assignment_id is not null then
    select * into v_assignment from public.assignments where id = new.assignment_id;
  end if;
  if v_assignment.id is null then
    select * into v_assignment from public.assignments
    where course = new.course and title = new.assignment
    order by created_at desc
    limit 1;
  end if;

  v_grade_text := case
    when new.grade is not null then new.grade::text || '%'
    else 'graded'
  end;
  v_feedback := left(btrim(coalesce(new.feedback, '')), 140);
  v_detail := 'You scored ' || v_grade_text ||
              case when v_feedback <> '' then ' - ' || v_feedback else '' end;

  insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
  values (
    new.student_id,
    'submission_graded',
    'Your work was graded: ' || coalesce(nullif(v_assignment.title, ''), new.assignment),
    v_detail,
    'assignments.html',
    public.submission_grade_dedupe(new.id, new.grade, new.feedback, new.status)
  )
  on conflict (user_id, dedupe_key) do nothing;

  return new;
end;
$$;

drop trigger if exists trg_notify_submission_graded on public.submissions;
create trigger trg_notify_submission_graded
  after update of status, grade, feedback on public.submissions
  for each row execute procedure public.notify_submission_graded();

-- ---------------------------------------------------------------------------
-- 4. Backfill: graded submissions from the last 14 days. submissions has no
--    graded_at column, so created_at is the recency proxy; the dedupe key is
--    identical to the trigger's, so anything already notified is skipped.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  v_assignment public.assignments%rowtype;
  v_grade_text text;
  v_feedback text;
  v_detail text;
begin
  for r in
    select s.id, s.student_id, s.assignment_id, s.assignment, s.course,
           s.grade, s.feedback, s.status
    from public.submissions s
    where s.status = 'graded'
      and s.student_id is not null
      and s.created_at > now() - interval '14 days'
  loop
    v_assignment := null;
    if r.assignment_id is not null then
      select * into v_assignment from public.assignments where id = r.assignment_id;
    end if;
    if v_assignment.id is null then
      select * into v_assignment from public.assignments
      where course = r.course and title = r.assignment
      order by created_at desc
      limit 1;
    end if;

    v_grade_text := case
      when r.grade is not null then r.grade::text || '%'
      else 'graded'
    end;
    v_feedback := left(btrim(coalesce(r.feedback, '')), 140);
    v_detail := 'You scored ' || v_grade_text ||
                case when v_feedback <> '' then ' - ' || v_feedback else '' end;

    insert into public.notifications (user_id, kind, title, detail, href, dedupe_key)
    values (
      r.student_id,
      'submission_graded',
      'Your work was graded: ' || coalesce(nullif(v_assignment.title, ''), r.assignment),
      v_detail,
      'assignments.html',
      public.submission_grade_dedupe(r.id, r.grade, r.feedback, r.status)
    )
    on conflict (user_id, dedupe_key) do nothing;
  end loop;
end;
$$;
