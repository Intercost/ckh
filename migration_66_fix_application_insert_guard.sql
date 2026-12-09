-- migration_66_fix_application_insert_guard.sql
-- Fixes migration_65 (and migration_61): _sec_guard_application_insert()
-- referenced columns that do not exist (admissions.teacher_id,
-- admissions.agreement_signed_name, teacher_applications.teacher_id).
-- plpgsql raises 'record "new" has no field ...' at runtime, so EVERY
-- student and teacher application insert from the website failed, after the
-- applicant's portal account had already been created. Only the nonexistent
-- column checks are removed; every other rule is unchanged.

create or replace function public._sec_guard_application_insert()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_recent integer;
begin
  -- Trusted writers bypass every check: admins (any scope) and anything
  -- that is NOT an anon/authenticated API caller (service role, SQL
  -- editor, pg_cron - auth.role() is 'service_role' or NULL there).
  -- auth.uid() alone cannot be used: it is NULL for anonymous callers too.
  if public.is_admin()
     or coalesce(auth.role(), '') not in ('anon', 'authenticated') then
    return new;
  end if;

  -- ---- sanity checks (anon + authenticated non-admin) ----
  if new.name is null or length(btrim(new.name)) = 0 or length(new.name) > 200 then
    raise exception 'A valid name is required.';
  end if;
  if new.email is not null and (
       length(new.email) > 200
       or new.email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
     ) then
    raise exception 'A valid email address is required.';
  end if;

  -- Known-typo domains are rejected outright (same list as the browser
  -- helper). This is deliberately narrow: only listed typos fail.
  if new.email is not null and public._sec_email_typo(new.email) then
    perform public._sec_log('application_email_typo_blocked',
      jsonb_build_object('table', tg_table_name,
                         'email', left(lower(btrim(new.email)), 120)));
    raise exception 'That email address looks misspelled. Please check it and try again.';
  end if;

  if tg_table_name = 'admissions' then
    if new.status is distinct from 'pending'::application_status then
      raise exception 'Invalid application status.';
    end if;
    if new.admin_note is not null or new.reviewed_at is not null
       or new.deposit_paid is true or new.deposit_paid_at is not null
       or new.programme_id is not null
       or new.agreement_accepted is true
       or new.agreement_accepted_at is not null
       or new.agreement_version is not null then
      raise exception 'Admin-only fields cannot be set on application.';
    end if;
    -- student_id links the application to a portal account. The signup flow
    -- sets it to the caller's OWN new auth id; pointing it at anyone else
    -- would let an applicant claim another person's record.
    if new.student_id is not null and new.student_id is distinct from auth.uid() then
      raise exception 'Invalid application.';
    end if;
  elsif tg_table_name = 'teacher_applications' then
    if new.status is distinct from 'pending'::application_status then
      raise exception 'Invalid application status.';
    end if;
    if new.admin_note is not null or new.reviewed_at is not null
       or new.interview_at is not null or new.interview_details is not null
       or new.interview_link is not null or new.waitlisted_at is not null
       or new.recommended_at is not null or new.recommended_by is not null
       or coalesce(new.info_request_count, 0) <> 0
       or coalesce(new.info_response_count, 0) <> 0
       or new.last_info_request_at is not null
       or new.last_info_response_at is not null
       or new.replied_seen_at is not null
       or coalesce(new.admin_note_history, '[]'::jsonb) <> '[]'::jsonb then
      raise exception 'Admin-only fields cannot be set on application.';
    end if;
    if new.documents is not null
       and (jsonb_typeof(new.documents) <> 'array'
            or jsonb_array_length(new.documents) > 20) then
      raise exception 'Invalid documents payload.';
    end if;
  end if;

  -- Per-email rate limit: max 5 applications per email address per hour.
  if new.email is not null and length(btrim(new.email)) > 3 then
    if tg_table_name = 'admissions' then
      select count(*) into v_recent
      from public.admissions a
      where lower(coalesce(a.email, '')) = lower(btrim(new.email))
        and a.submitted_at > now() - interval '1 hour';
    else
      select count(*) into v_recent
      from public.teacher_applications t
      where lower(coalesce(t.email, '')) = lower(btrim(new.email))
        and t.submitted_at > now() - interval '1 hour';
    end if;
    if v_recent >= 5 then
      perform public._sec_log('application_insert_rate_limited',
        jsonb_build_object('table', tg_table_name, 'email', left(new.email, 120)));
      raise exception 'Too many applications from this email address. Please try again later.';
    end if;
  end if;
  return new;
end;
$$;
