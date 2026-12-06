-- migration_42_notification_state.sql
--
-- Per-user read/dismiss state for the portal notification bell
-- (js/db.js initPortalNotificationBell / getPortalNotificationItems).
--
-- Notification items are generated on the fly from live data, so their
-- "seen" state cannot live on the source rows. This table stores, per
-- signed-in user, whether a given notification id is 'read' or
-- 'dismissed' (no row = unread). The bell keeps working without the table
-- (localStorage fallback), but cross-device persistence needs it.
--
-- notif_id values are the stable ids produced by
-- getPortalNotificationItems (e.g. "booking-<id>-booked-<ts>",
-- "tuition-credit-<n>", "admissions-pending-<n>"). Rows whose notif_id no
-- longer matches any generated item are pruned by the client after 60
-- days.
--
-- RLS: a user can only ever see/change their own rows
-- (auth.uid() = user_id). user_id is the profile id, which equals the
-- Supabase auth user id.
--
-- Idempotent: safe to run more than once in the Supabase SQL editor.
-- Plain DDL only - no plpgsql, so no ambiguous-column pitfalls.
-- Run AFTER migration_41 (order does not strictly matter).

create table if not exists public.notification_state (
  user_id    uuid        not null references public.profiles(id) on delete cascade,
  notif_id   text        not null,
  state      text        not null check (state in ('read', 'dismissed')),
  updated_at timestamptz not null default now(),
  primary key (user_id, notif_id)
);

alter table public.notification_state enable row level security;

drop policy if exists notification_state_own on public.notification_state;
create policy notification_state_own on public.notification_state
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
