-- Agreed term pricing by curriculum and Key Stage.
-- Run after migration_9_semesters_and_timetable.sql. Safe to re-run: updates these seed prices.
create table if not exists public.curriculum_term_fees (
  curriculum_key text not null check (curriculum_key in ('cambridge','pearson','ib','american','cbc')),
  key_stage text not null check (key_stage in ('KS1','KS2','KS3','KS4','KS5')),
  term_fee_kes numeric not null check (term_fee_kes >= 0),
  deposit_percent numeric not null default 50 check (deposit_percent >= 0 and deposit_percent <= 100),
  lessons_per_term integer check (lessons_per_term is null or lessons_per_term >= 5),
  updated_at timestamptz not null default now(),
  primary key (curriculum_key, key_stage)
);

alter table public.curriculum_term_fees enable row level security;
drop policy if exists curriculum_term_fees_read on public.curriculum_term_fees;
drop policy if exists curriculum_term_fees_admin_write on public.curriculum_term_fees;
create policy curriculum_term_fees_read on public.curriculum_term_fees
  for select using (auth.role() = 'authenticated');
create policy curriculum_term_fees_admin_write on public.curriculum_term_fees
  for all using (public.is_admin()) with check (public.is_admin());

-- Prices follow CKH_Fee_Structure.pdf. The schedule lists the fee PER SEMESTER (two a year),
-- but term_fee_kes holds the ANNUAL fee (a semester is half; see migration_20), so each
-- value below is the per-semester fee x 2.
-- Per semester: Cambridge and Pearson use the base rate; IB/American add KES 20,000 to each
-- stage; CBC subtracts KES 30,000.
insert into public.curriculum_term_fees (curriculum_key, key_stage, term_fee_kes, deposit_percent)
select curriculum_key, key_stage, (base_fee + adjustment) * 2, 50
from (values
  ('KS1',96000),('KS2',120000),('KS3',150000),('KS4',192000),('KS5',228000)
) as stages(key_stage,base_fee)
cross join (values
  ('cambridge',0),('pearson',0),('ib',20000),('american',20000),('cbc',-30000)
) as curricula(curriculum_key,adjustment)
on conflict (curriculum_key,key_stage) do update
set term_fee_kes = excluded.term_fee_kes,
    deposit_percent = excluded.deposit_percent,
    updated_at = now();
