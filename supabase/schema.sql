-- Family Asset Manager: one private JSON document per authenticated admin user.
-- Run this entire script in Supabase SQL Editor.
create table if not exists public.app_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.app_state enable row level security;
drop policy if exists "Only owner can read app state" on public.app_state;
drop policy if exists "Only owner can insert app state" on public.app_state;
drop policy if exists "Only owner can update app state" on public.app_state;
create policy "Only owner can read app state" on public.app_state for select to authenticated using (auth.uid() = user_id);
create policy "Only owner can insert app state" on public.app_state for insert to authenticated with check (auth.uid() = user_id);
create policy "Only owner can update app state" on public.app_state for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
revoke all on public.app_state from anon;
grant select, insert, update on public.app_state to authenticated;
