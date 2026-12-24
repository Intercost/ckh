-- Visitor comments for the homepage. Hidden until approved (Table Editor > site_reviews > approved = true).
create table if not exists public.site_reviews (
  id bigint generated always as identity primary key,
  name text not null check (char_length(btrim(name)) between 2 and 60),
  role text not null check (role in ('Parent','Student')),
  comment text not null check (char_length(btrim(comment)) between 10 and 400),
  approved boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.site_reviews enable row level security;
revoke all on public.site_reviews from anon, authenticated;
grant select on public.site_reviews to anon, authenticated;
grant insert (name, role, comment) on public.site_reviews to anon, authenticated;
drop policy if exists site_reviews_read on public.site_reviews;
create policy site_reviews_read on public.site_reviews for select using (approved);
drop policy if exists site_reviews_add on public.site_reviews;
create policy site_reviews_add on public.site_reviews for insert with check (not approved);
