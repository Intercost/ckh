-- migration_35_replied_flag.sql
--
-- "Replied with documents" tracking for the teacher "request more info"
-- workflow. respond_to_more_info() sets status back to 'pending', which
-- makes a reply indistinguishable from a brand-new application. These
-- columns let the admin tell them apart and clear the flag once reviewed.
--
--   last_info_request_at   - when the admin last asked for more info
--   last_info_response_at  - when the applicant last replied with documents
--   replied_seen_at        - when the admin last opened that application
--
-- An application counts as "replied" when:
--   status = 'pending'
--   AND last_info_response_at IS NOT NULL
--   AND last_info_response_at > last_info_request_at (or no request recorded)
--   AND (replied_seen_at IS NULL OR last_info_response_at > replied_seen_at)
--
-- Idempotent: safe to re-run in the Supabase SQL editor.

alter table public.teacher_applications
  add column if not exists last_info_request_at timestamptz,
  add column if not exists last_info_response_at timestamptz,
  add column if not exists replied_seen_at timestamptz;

-- Backfill response times for replies that already happened, using the
-- 'applicant' entries in admin_note_history (fall back to reviewed_at).
update public.teacher_applications t
set last_info_response_at = (
  select (h ->> 'at')::timestamptz
  from jsonb_array_elements(coalesce(t.admin_note_history, '[]'::jsonb)) h
  where h ->> 'by' = 'applicant'
  order by (h ->> 'at')::timestamptz desc
  limit 1
)
where t.info_response_count > 0
  and t.last_info_response_at is null;

update public.teacher_applications
set last_info_response_at = reviewed_at
where info_response_count > 0
  and last_info_response_at is null
  and reviewed_at is not null;

-- Same function as migration_33, plus:
--   * stamps last_info_response_at and clears replied_seen_at
--   * tags each appended document with 'at' so the admin modal can mark
--     the newly uploaded files as NEW
create or replace function public.respond_to_more_info(
  p_ref text,
  p_email text,
  p_documents jsonb
)
returns table (id text, status application_status, documents jsonb, admin_note text)
language plpgsql security definer set search_path = public
as $$
declare
  v_app public.teacher_applications%rowtype;
  v_docs jsonb;
  v_new_docs jsonb := '[]'::jsonb;
  v_doc jsonb;
  v_received integer := 0;
begin
  select * into v_app
  from public.teacher_applications a
  where upper(a.id) = upper(trim(p_ref))
    and lower(trim(a.email)) = lower(trim(p_email))
  limit 1;

  if not found then
    raise exception 'Application not found for that reference and email.';
  end if;
  if v_app.status is distinct from 'more_info' then
    raise exception 'This application is not waiting for more information (status: %).', v_app.status;
  end if;

  -- Only accept document entries that look like {name, path} uploads into the
  -- applications storage bucket.
  if p_documents is not null and jsonb_typeof(p_documents) = 'array' then
    for v_doc in select * from jsonb_array_elements(p_documents) loop
      if nullif(btrim(coalesce(v_doc ->> 'path', '')), '') is not null
         and (v_doc ->> 'path') like 'teachers/%' then
        v_new_docs := v_new_docs || jsonb_build_array(jsonb_build_object(
          'name', coalesce(nullif(btrim(v_doc ->> 'name'), ''), 'Document'),
          'path', v_doc ->> 'path',
          'type', coalesce(v_doc ->> 'type', ''),
          'kind', coalesce(v_doc ->> 'kind', ''),
          'at', now()
        ));
      end if;
    end loop;
  end if;
  v_received := jsonb_array_length(v_new_docs);
  if v_received = 0 then
    raise exception 'Please attach at least one document before sending.';
  end if;

  v_docs := coalesce(v_app.documents, '[]'::jsonb) || v_new_docs;

  update public.teacher_applications
  set status = 'pending',
      documents = v_docs,
      info_response_count = info_response_count + 1,
      last_info_response_at = now(),
      replied_seen_at = null,
      admin_note = 'Documents received - back in the review queue.',
      admin_note_history = coalesce(admin_note_history, '[]'::jsonb) || jsonb_build_array(
        jsonb_build_object(
          'at', now(),
          'by', 'applicant',
          'note', 'Applicant uploaded ' || v_received || ' document' || case when v_received = 1 then '' else 's' end || ' in response to the request for more information.'
        )
      ),
      reviewed_at = now()
  where public.teacher_applications.id = v_app.id
  returning * into v_app;

  return query select v_app.id, v_app.status, v_app.documents, v_app.admin_note;
end;
$$;

revoke all on function public.respond_to_more_info(text, text, jsonb) from public;
grant execute on function public.respond_to_more_info(text, text, jsonb) to anon, authenticated;
