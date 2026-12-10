-- ===========================================================================
-- migration_70_fee_usd.sql
--
-- Fees are now STORED and shown in US dollars (Danny's decision). Existing
-- KES amounts are converted at the school's rate KES 129 = USD 1.
--
--   * curriculum_term_fees.annual_fee_usd  - annual full-time fee in USD
--     (term_fee_kes keeps the legacy KES value for reference; a semester is
--     still half the annual fee)
--   * programme_fees.annual_fee_usd        - annual programme fee in USD
--     (annual_fee keeps the legacy KES value)
--
-- The app reads annual_fee_usd first and falls back to term_fee_kes/129 or
-- annual_fee/129, so this is safe to run before or after the front-end
-- deploy. New fee edits write BOTH columns (USD canonical, KES mirror) so
-- any older page still shows a consistent KES figure.
--
-- Idempotent. Run AFTER migration_69.
-- ===========================================================================

alter table public.curriculum_term_fees
  add column if not exists annual_fee_usd numeric;

alter table public.programme_fees
  add column if not exists annual_fee_usd numeric;

-- Backfill USD from the KES values (129 KES = 1 USD).
update public.curriculum_term_fees
set annual_fee_usd = round(term_fee_kes / 129.0)
where annual_fee_usd is null and term_fee_kes is not null;

update public.programme_fees
set annual_fee_usd = round(annual_fee / 129.0)
where annual_fee_usd is null and annual_fee is not null;

-- Sanity check (commented):
-- select curriculum_key, key_stage, term_fee_kes, annual_fee_usd
-- from public.curriculum_term_fees order by curriculum_key, key_stage;
