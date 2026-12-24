-- ============================================================
-- Measure Track — Try-on previews (v1)
-- Run AFTER schema.sql / schema-migration.sql in the Supabase SQL Editor.
-- Safe to re-run.
-- ============================================================

-- 1. Table ----------------------------------------------------
create table if not exists public.tryons (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  client_id     uuid not null references public.clients(id) on delete cascade,
  title         text not null check (char_length(btrim(title)) between 1 and 120),
  status        text not null default 'pending' check (status in ('pending', 'success', 'failed')),
  is_mock       boolean not null default false,
  clothsy_id    text,
  result_path   text,
  duration_ms   integer check (duration_ms >= 0),
  error_code    text,
  error_message text,
  started_at    timestamptz,          -- when Clothsy accepted the create call
  consent_at    timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint tryons_success_needs_result check (status <> 'success' or result_path is not null)
);

create index if not exists idx_tryons_user on public.tryons(user_id);
create index if not exists idx_tryons_client_created on public.tryons(client_id, created_at desc);
create unique index if not exists idx_tryons_clothsy_id on public.tryons(clothsy_id) where clothsy_id is not null;

-- 2. Row Level Security ---------------------------------------
alter table public.tryons enable row level security;

drop policy if exists "Users can view own tryons" on public.tryons;
create policy "Users can view own tryons"
  on public.tryons for select
  using (auth.uid() = user_id);

-- Insert and update are not granted to the browser. The API writes with the
-- service role after checking ownership. A policy here would also allow the
-- logged-in user to write directly with the anon key.
drop policy if exists "Users can create tryons for own clients" on public.tryons;
drop policy if exists "Users can update own tryons" on public.tryons;
drop policy if exists "Users can delete own tryons" on public.tryons;

-- Delete policy intentionally omitted in v1 (delete feature comes later).

-- 3. Per-account + global try-on limits -----------------------
-- Counts EVERY non-mock row regardless of status: pending, success and
-- failed all occupy a slot. A failed preview never frees quota (so changing
-- a pending row to failed cannot buy another try-on), and neither does the
-- credit refund. A row only stops counting when it is deleted (for example
-- by deleting its client, which cascades).
-- Adjust max_per_account / max_total below to change the limits.
-- Does not use auth.uid() or the session role. Server writes run as the
-- service role, where auth.uid() is null. The per-account count is NEW.user_id.
create or replace function public.enforce_tryon_limits()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  account_count   integer;
  total_count     integer;
  max_per_account constant integer := 15;
  max_total       constant integer := 70;
begin
  -- Mock rows never spend credits and never count toward either limit.
  if new.is_mock then
    return new;
  end if;

  -- Serialize real inserts so two simultaneous requests cannot both pass
  -- when only one slot is left. The lock is released when the insert's
  -- transaction ends. One global lock covers both limits and avoids
  -- per-account lock-ordering deadlocks.
  perform pg_advisory_xact_lock(
    hashtext('measure_track'),
    hashtext('tryon_limits')
  );

  select
    count(*) filter (where t.user_id = new.user_id),
    count(*)
  into account_count, total_count
  from public.tryons t
  where t.is_mock = false;

  if account_count >= max_per_account then
    raise exception 'TRYON_LIMIT_REACHED' using errcode = 'P0001';
  end if;

  if total_count >= max_total then
    raise exception 'TRYON_GLOBAL_LIMIT_REACHED' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

drop trigger if exists tryons_enforce_limits on public.tryons;
create trigger tryons_enforce_limits
  before insert on public.tryons
  for each row execute function public.enforce_tryon_limits();

-- 4. Freeze finished rows and immutable columns ----------------
-- A row can be updated only while status = 'pending'. Once success or
-- failed, no update is accepted (so nobody can flip a status to free a
-- limit slot). Identity columns cannot be changed even while pending.
-- Does not use auth.uid() or the session role; it compares OLD and NEW only,
-- so a service-role update is held to the same rules.
create or replace function public.guard_tryon_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.status <> 'pending' then
    raise exception 'TRYON_ALREADY_FINISHED' using errcode = 'P0001';
  end if;

  if new.id <> old.id
     or new.user_id <> old.user_id
     or new.client_id <> old.client_id
     or new.title <> old.title
     or new.is_mock <> old.is_mock
     or new.consent_at <> old.consent_at
     or new.created_at <> old.created_at then
    raise exception 'TRYON_IMMUTABLE_FIELDS' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

drop trigger if exists tryons_guard_update on public.tryons;
create trigger tryons_guard_update
  before update on public.tryons
  for each row execute function public.guard_tryon_update();

-- 5. Private storage bucket -----------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tryon-results', 'tryon-results', false, 10485760,
        array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

-- Objects are stored at: {user_id}/{client_id}/{tryon_id}
-- Authenticated users can read their own objects (signed URLs). They cannot
-- insert or overwrite them; the API uploads with the service role.
drop policy if exists "Users can read own tryon results" on storage.objects;
create policy "Users can read own tryon results"
  on storage.objects for select
  using (bucket_id = 'tryon-results'
         and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "Users can upload own tryon results" on storage.objects;
drop policy if exists "Users can update own tryon results" on storage.objects;

-- Data API: read own rows only. Do not grant insert/update/delete to the
-- browser roles. Do not revoke service_role; the API writes with that key.
revoke all on table public.tryons from public, anon, authenticated;
grant select on table public.tryons to authenticated;
