-- ===========================================================================
-- migration_69_class_reminders.sql
--
-- 15-minute pre-class reminder emails (student portal live classes).
--
-- Design:
--   * class_reminders_sent records ONE row per (class, student) AFTER the
--     reminder email is accepted by the provider - the unique constraint
--     makes "send only once" enforceable even if the cron job runs twice.
--   * A pg_cron job calls the `class-reminders` Edge Function every minute
--     via pg_net. The function finds virtual_classes starting in ~15
--     minutes, resolves recipients (one-to-one -> that student only;
--     course class -> enrolled students of the teacher's matching courses),
--     sends through Resend, then inserts the sent rows.
--   * Email delivery (delivered/bounced) is tracked separately by
--     migration_65's resend-webhook - reminders respect that pipeline.
--
-- Requires: pg_cron + pg_net extensions (Supabase: Database > Extensions).
-- The Edge Function must be deployed and CRON_SECRET set as a secret.
--
-- Idempotent. Run AFTER migration_68.
-- ===========================================================================

create table if not exists public.class_reminders_sent (
  id         bigint generated always as identity primary key,
  class_id   text not null,
  student_id uuid not null references public.profiles(id) on delete cascade,
  email      text not null,
  sent_at    timestamptz not null default now(),
  unique (class_id, student_id)
);

create index if not exists class_reminders_sent_class_idx
  on public.class_reminders_sent (class_id);

alter table public.class_reminders_sent enable row level security;

-- Students may see that THEY were reminded (portal could show it later);
-- nobody else reads this table. Writes come from the Edge Function's
-- service role, which bypasses RLS.
drop policy if exists "class_reminders_sent_own_read" on public.class_reminders_sent;
create policy "class_reminders_sent_own_read" on public.class_reminders_sent
  for select using (student_id = auth.uid());

grant select on public.class_reminders_sent to authenticated;

-- ---------------------------------------------------------------------------
-- pg_cron schedule (every minute). The Edge Function itself decides which
-- classes are inside the 15-minute window, so a 1-minute tick is fine.
--
-- BEFORE RUNNING: replace <PROJECT_REF> and <CRON_SECRET> below, and make
-- sure the `class-reminders` function is deployed with CRON_SECRET set:
--   supabase secrets set CRON_SECRET=<same value>
-- ---------------------------------------------------------------------------
-- select cron.schedule(
--   'ckh-class-reminders',
--   '* * * * *',
--   $job$
--   select net.http_post(
--     url := 'https://<PROJECT_REF>.supabase.co/functions/v1/class-reminders',
--     headers := jsonb_build_object(
--       'Content-Type', 'application/json',
--       'x-cron-secret', '<CRON_SECRET>'
--     ),
--     body := '{}'::jsonb
--   );
--   $job$
-- );
--
-- To remove later: select cron.unschedule('ckh-class-reminders');
