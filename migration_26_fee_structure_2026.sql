-- Fee structure update from CKH_Fee_Structure.pdf (December 2026).
--
-- The PDF lists the FULL-TIME fee PER SEMESTER (two semesters a year, KES 129 = USD 1).
-- curriculum_term_fees.term_fee_kes holds the ANNUAL fee (a semester is half; see
-- migration_20), so annual = 2 x the PDF's semester fee.
--
-- Run after migration_14 and migration_20. Safe to re-run.
-- WARNING: this overwrites the fee on all 25 curriculum / Key Stage rows, including any
-- amounts an admin edited on the Finance page. Lessons-per-term is left as it is.
-- Payments already recorded keep the amount they were saved with.
--
-- Unchanged and already matching the PDF: 50% deposit, KES 10,000 (USD 78) one-time
-- registration fee, and the KCB / Paybill 522522 / PayPal payment details.

insert into public.curriculum_term_fees (curriculum_key, key_stage, term_fee_kes, deposit_percent)
select curriculum_key, key_stage, (base_fee + adjustment) * 2, 50
from (values
  ('KS1', 96000), ('KS2', 120000), ('KS3', 150000), ('KS4', 192000), ('KS5', 228000)
) as stages(key_stage, base_fee)
cross join (values
  ('cambridge', 0), ('pearson', 0), ('ib', 20000), ('american', 20000), ('cbc', -30000)
) as curricula(curriculum_key, adjustment)
on conflict (curriculum_key, key_stage) do update
set term_fee_kes = excluded.term_fee_kes,
    deposit_percent = excluded.deposit_percent,
    updated_at = now();

-- Check: semester_usd should match the "Full-time fee per semester" table in the PDF.
select curriculum_key,
       key_stage,
       term_fee_kes as annual_kes,
       round(term_fee_kes / 2.0) as semester_kes,
       round(term_fee_kes / 2.0 / 129) as semester_usd
from public.curriculum_term_fees
order by curriculum_key, key_stage;
