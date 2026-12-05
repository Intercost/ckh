-- One annual fee per curriculum and Key Stage, the same for full-time and tuition students.
-- curriculum_term_fees.term_fee_kes holds that ANNUAL amount; each semester is half.
-- Tuition students pay per five-lesson pack: 60 planned lessons per semester = 12 packs,
-- capped at the semester fee, with the final pack taking the remainder.
comment on column public.curriculum_term_fees.term_fee_kes is 'Annual fee in KES (semester fee = half). Same for full-time and tuition.';

-- The school selected a fixed planning value: 60 prepaid lessons per semester (12 five-lesson packs).
update public.curriculum_term_fees
set lessons_per_term = 60, updated_at = now()
where lessons_per_term is distinct from 60;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'curriculum_term_fees_lessons_multiple_of_five'
      and conrelid = 'public.curriculum_term_fees'::regclass
  ) then
    alter table public.curriculum_term_fees
      add constraint curriculum_term_fees_lessons_multiple_of_five
      check (lessons_per_term is null or lessons_per_term >= 5 and lessons_per_term % 5 = 0);
  end if;
end $$;

create table if not exists public.tuition_semester_balance_payments (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.profiles(id) on delete cascade,
  academic_year_start integer not null check (academic_year_start >= 2020),
  semester text not null check (semester in ('fall','spring')),
  amount numeric not null check (amount > 0),
  paid_at timestamptz not null default now(),
  confirmed_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (student_id, academic_year_start, semester)
);

alter table public.tuition_semester_balance_payments enable row level security;
drop policy if exists tuition_semester_balances_admin_all on public.tuition_semester_balance_payments;
drop policy if exists tuition_semester_balances_student_read on public.tuition_semester_balance_payments;
create policy tuition_semester_balances_admin_all on public.tuition_semester_balance_payments
  for all using (public.is_admin()) with check (public.is_admin());
create policy tuition_semester_balances_student_read on public.tuition_semester_balance_payments
  for select using (student_id = auth.uid());
revoke all on public.tuition_semester_balance_payments from anon;

grant select on public.tuition_semester_balance_payments to authenticated;
grant insert, update, delete on public.tuition_semester_balance_payments to authenticated;

-- Package inserts are calculated and capped atomically in the database, per student and semester.
create or replace function public.record_tuition_lesson_package(
  p_student_id uuid,
  p_academic_year_start integer,
  p_semester text
) returns setof public.tuition_lesson_packages
language plpgsql security definer set search_path = public
as $$
declare
  v_profile public.profiles%rowtype;
  v_curriculum text;
  v_level text;
  v_curriculum_key text;
  v_key_stage text;
  v_match text[];
  v_fee numeric;
  v_lessons integer;
  v_pack_limit integer;
  v_pack_count integer;
  v_paid numeric;
  v_balance numeric;
  v_amount numeric;
begin
  if not public.is_admin() then raise exception 'Only an admin can confirm tuition payments.'; end if;
  if p_semester not in ('fall','spring') then raise exception 'Choose a valid semester.'; end if;
  if ((now() at time zone 'Africa/Nairobi')::date > case when p_semester = 'fall' then make_date(p_academic_year_start + 1, 1, 31) else make_date(p_academic_year_start + 1, 6, 30) end) then
    raise exception 'This semester has ended; record its remaining balance instead of selling another lesson pack.';
  end if;
  select * into v_profile from public.profiles where id = p_student_id for update;
  if not found or v_profile.role <> 'student' or lower(coalesce(v_profile.learning_type,'')) <> 'tuition' then
    raise exception 'Lesson packs can only be recorded for tuition students.';
  end if;
  select a.curriculum, a.level into v_curriculum, v_level
  from public.admissions a
  where a.student_id = p_student_id and a.status = 'approved'
  order by a.submitted_at desc limit 1;
  if not found then raise exception 'No approved tuition application was found for this student.'; end if;

  v_curriculum_key := case
    when lower(coalesce(v_curriculum,'')) ~ '(cbc|cbe|competency)' then 'cbc'
    when lower(coalesce(v_curriculum,'')) ~ '(international baccalaureate|(^|[^a-z])ib([^a-z]|$))' then 'ib'
    when lower(coalesce(v_curriculum,'')) ~ '(american|us curriculum|usd)' then 'american'
    when lower(coalesce(v_curriculum,'')) ~ '(pearson|edexcel)' then 'pearson'
    when lower(coalesce(v_curriculum,'')) ~ '(cambridge|igcse)' then 'cambridge'
    else null end;
  v_match := regexp_match(coalesce(v_level,''), '(?i)KS[[:space:]]*([1-5])');
  if v_match is not null then
    v_key_stage := 'KS' || v_match[1];
  else
    v_match := regexp_match(coalesce(v_level,''), '(?i)(year|grade|class)[[:space:]]*([0-9]{1,2})');
    if v_match is null then v_match := regexp_match(coalesce(v_level,''), '([0-9]{1,2})'); end if;
    if v_match is not null then
      declare v_year integer;
      begin
        v_year := (v_match[array_length(v_match,1)])::integer;
        v_key_stage := case when v_year between 1 and 2 then 'KS1' when v_year between 3 and 6 then 'KS2'
          when v_year between 7 and 9 then 'KS3' when v_year between 10 and 11 then 'KS4'
          when v_year between 12 and 13 then 'KS5' else null end;
      end;
    end if;
  end if;
  if v_curriculum_key is null or v_key_stage is null then raise exception 'Could not match this student to a tuition fee.'; end if;
  select term_fee_kes, lessons_per_term into v_fee, v_lessons
  from public.curriculum_term_fees where curriculum_key = v_curriculum_key and key_stage = v_key_stage;
  if v_fee is null or v_fee <= 0 then raise exception 'Set the annual fee for this curriculum and key stage first.'; end if;
  if v_lessons is null or v_lessons < 5 or v_lessons % 5 <> 0 then raise exception 'Set planned tuition lessons to a multiple of five.'; end if;

  v_pack_limit := v_lessons / 5;
  select count(*)::integer, coalesce(sum(amount),0) into v_pack_count, v_paid
  from public.tuition_lesson_packages
  where student_id = p_student_id and academic_year_start = p_academic_year_start
    and semester = p_semester and status = 'paid';
  v_balance := greatest(0, round(v_fee / 2) - v_paid);
  if v_pack_count >= v_pack_limit or v_balance <= 0 then raise exception 'The tuition semester fee cap has been reached.'; end if;
  if v_pack_count + 1 = v_pack_limit then v_amount := v_balance;
  else v_amount := least(v_balance, floor(round(v_fee / 2) / v_pack_limit)); end if;
  if v_amount <= 0 then raise exception 'The next tuition pack has no balance due.'; end if;

  return query
    insert into public.tuition_lesson_packages(student_id, academic_year_start, semester, amount, lessons_purchased, lessons_remaining, status)
    values (p_student_id, p_academic_year_start, p_semester, v_amount, 5, 5, 'paid')
    returning *;
end;
$$;
revoke all on function public.record_tuition_lesson_package(uuid,integer,text) from public, anon;
grant execute on function public.record_tuition_lesson_package(uuid,integer,text) to authenticated;

-- Authenticated users can view packages according to existing RLS; they cannot insert/update them directly.
revoke insert, update, delete on public.tuition_lesson_packages from authenticated;
grant select on public.tuition_lesson_packages to authenticated;
