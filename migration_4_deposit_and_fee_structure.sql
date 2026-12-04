-- ============================================================================
-- Migration 4: admission deposit (fee structure + payment details).
--
-- Adds: programme_fees (per-programme fee + deposit %), payment_settings (KCB
-- Paybill/account shown to admitted students), and admissions.deposit_paid so
-- an admin can mark a deposit as received.
--
-- Run ONCE in the Supabase SQL editor on the LIVE project. Safe to re-run: it
-- never overwrites fees or payment details an admin has already edited.
-- The fee amounts seeded here are PLACEHOLDERS until the real fees are agreed.
-- ============================================================================

alter table admissions add column if not exists deposit_paid    boolean not null default false;
alter table admissions add column if not exists deposit_paid_at timestamptz;

-- Programme fee structure: one row per programme (amounts in KES). Admins edit
-- this from the admin Finance page. Admitted students are asked to pay
-- deposit_percent % of annual_fee to secure their place.
create table if not exists programme_fees (
  programme_id    uuid primary key references programmes (id) on delete cascade,
  annual_fee      numeric not null default 0 check (annual_fee >= 0),
  deposit_percent numeric not null default 50 check (deposit_percent >= 0 and deposit_percent <= 100),
  updated_at      timestamptz not null default now()
);

-- School payment details (KCB bank / M-Pesa Paybill) shown to admitted students.
-- Always a single row (id = 1); admins edit it on the Finance page.
create table if not exists payment_settings (
  id             int primary key default 1 check (id = 1),
  bank_name      text,
  paybill        text,
  account_number text,
  account_name   text,
  notes          text,
  updated_at     timestamptz not null default now()
);

alter table programme_fees   enable row level security;
alter table payment_settings enable row level security;

drop policy if exists "programme_fees_read"    on programme_fees;
drop policy if exists "programme_fees_write"   on programme_fees;
drop policy if exists "payment_settings_read"  on payment_settings;
drop policy if exists "payment_settings_write" on payment_settings;

create policy "programme_fees_read"    on programme_fees   for select using (auth.role() = 'authenticated');
create policy "programme_fees_write"   on programme_fees   for all using (is_admin()) with check (is_admin());
create policy "payment_settings_read"  on payment_settings for select using (auth.role() = 'authenticated');
create policy "payment_settings_write" on payment_settings for all using (is_admin()) with check (is_admin());

-- Payment details supplied by the school (editable later on the Finance page).
-- "on conflict do nothing" so re-running never overwrites an admin's edits.
insert into payment_settings (id, bank_name, paybill, account_number, account_name, notes)
values (1, 'KCB Bank', '522522', '1223531368', null,
        'Keep your M-Pesa confirmation message as proof of payment. This notice clears once the school confirms your deposit.')
on conflict (id) do nothing;

-- PLACEHOLDER fees (KES per year) so the deposit notice has numbers to show
-- until the real fee structure is agreed. Admins change these on the Finance page.
insert into programme_fees (programme_id, annual_fee, deposit_percent)
select p.id,
       case
         when p.name ilike '%PYP%'                                 then 320000
         when p.name ilike '%MYP%'                                 then 380000
         when p.name ilike '%Diploma%'                             then 520000
         when p.name ilike '%CBE%' or p.name ilike '%Competency%'  then 150000
         when p.name ilike '%Primary%'                             then 240000
         when p.name ilike '%Lower Secondary%'                     then 290000
         when p.name ilike '%IGCSE%'                               then 360000
         when p.name ilike '%A-Level%' or p.name ilike '%A Level%' then 420000
         else 250000
       end,
       50
from programmes p
on conflict (programme_id) do nothing;
