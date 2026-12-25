-- Measure Track — try-on upload records
-- Run AFTER schema-tryons.sql in the Supabase SQL editor.
-- Safe to re-run. Do not grant this table to anon or authenticated.
--
-- client_id is nullable on purpose. Deleting a client sets it to null and
-- keeps the row, so that delete cannot free an upload slot.

create table if not exists public.tryon_uploads (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  client_id  uuid references public.clients(id) on delete set null,
  image_id   text,
  is_mock    boolean not null default false,
  expires_at timestamptz not null default (now() + interval '24 hours'),
  created_at timestamptz not null default now()
);

-- Existing installs may have been created with a not-null cascade column.
alter table public.tryon_uploads drop constraint if exists tryon_uploads_client_id_fkey;
alter table public.tryon_uploads alter column client_id drop not null;
alter table public.tryon_uploads
  add constraint tryon_uploads_client_id_fkey
  foreign key (client_id) references public.clients(id) on delete set null;

create unique index if not exists idx_tryon_uploads_image_id
  on public.tryon_uploads(image_id) where image_id is not null;
create index if not exists idx_tryon_uploads_recent
  on public.tryon_uploads(created_at) where is_mock = false;

alter table public.tryon_uploads enable row level security;
revoke all on table public.tryon_uploads from public, anon, authenticated;

-- Does not use auth.uid() or the session role. Service-role inserts still
-- count by NEW.user_id. Mock rows do not count. Rows whose client was
-- deleted stay in the count because client_id is set to null, not removed.
create or replace function public.enforce_upload_limits()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  account_count   integer;
  total_count     integer;
  max_per_account constant integer := 8;
  max_total       constant integer := 20;
begin
  if new.is_mock then
    return new;
  end if;

  perform pg_advisory_xact_lock(
    hashtext('measure_track'),
    hashtext('upload_limits')
  );

  select
    count(*) filter (where t.user_id = new.user_id),
    count(*)
  into account_count, total_count
  from public.tryon_uploads t
  where t.is_mock = false
    and t.created_at > now() - interval '10 minutes';

  if account_count >= max_per_account then
    raise exception 'UPLOAD_LIMIT_REACHED' using errcode = 'P0001';
  end if;

  if total_count >= max_total then
    raise exception 'UPLOAD_GLOBAL_LIMIT_REACHED' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

drop trigger if exists tryon_uploads_enforce_limits on public.tryon_uploads;
create trigger tryon_uploads_enforce_limits
  before insert on public.tryon_uploads
  for each row execute function public.enforce_upload_limits();
