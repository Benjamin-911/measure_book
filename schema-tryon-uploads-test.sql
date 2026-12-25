-- Upload-limit checks. Run in the Supabase SQL editor AFTER schema-tryon-uploads.sql.
-- The whole script rolls back. It does not leave rows or delete a real client.
--
-- auth.uid() is null here. A passing limit check proves the count uses
-- NEW.user_id. Deleting the probe client must leave the upload rows in place
-- with client_id null, and those rows must still occupy slots.

begin;

set local session_replication_role = replica;

create temp table upload_probe (
  client_id uuid,
  user_id uuid
);

insert into public.clients (id, user_id, name)
select 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', u.id, 'upload-limit-probe'
from auth.users u
limit 1;

insert into upload_probe (client_id, user_id)
select c.id, c.user_id
from public.clients c
where c.id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

set local session_replication_role = origin;

do $$
declare
  v_user uuid;
  v_client uuid;
  v_existing integer;
  v_global integer;
  v_needed integer;
  v_kept integer;
  i integer;
begin
  if auth.uid() is not null then
    raise exception 'FAIL: auth.uid() is set (%). Run this in the SQL editor.', auth.uid();
  end if;

  select user_id, client_id into v_user, v_client from upload_probe;
  if v_user is null or v_client is null then
    raise exception 'FAIL: could not create the probe client. Is auth.users empty?';
  end if;

  select
    count(*) filter (where t.user_id = v_user),
    count(*)
  into v_existing, v_global
  from public.tryon_uploads t
  where t.is_mock = false
    and t.created_at > now() - interval '10 minutes';

  v_needed := greatest(0, 8 - v_existing);
  if v_needed > 0 and (20 - v_global) < v_needed then
    raise exception 'FAIL: not enough global room to fill this account (account %, global %). Wait 10 minutes and retry.', v_existing, v_global;
  end if;

  for i in 1 .. v_needed loop
    insert into public.tryon_uploads (user_id, client_id, image_id, is_mock)
    values (v_user, v_client, 'probe-' || gen_random_uuid()::text, false);
  end loop;

  begin
    insert into public.tryon_uploads (user_id, client_id, image_id, is_mock)
    values (v_user, v_client, 'probe-over-' || gen_random_uuid()::text, false);
    raise exception 'FAIL: insert past 8 succeeded while auth.uid() is null';
  exception
    when others then
      if sqlerrm like '%UPLOAD_LIMIT_REACHED%' then
        raise notice 'PASS: per-user upload limit fired for NEW.user_id';
      else
        raise;
      end if;
  end;

  delete from public.clients where id = v_client;

  if exists (
    select 1 from public.tryon_uploads
    where client_id = v_client
  ) then
    raise exception 'FAIL: upload rows still reference the deleted client';
  end if;

  select count(*) into v_kept
  from public.tryon_uploads
  where user_id = v_user
    and client_id is null
    and is_mock = false
    and image_id like 'probe-%';

  if v_kept < v_needed then
    raise exception 'FAIL: deleting the client removed upload rows (% kept, % expected)', v_kept, v_needed;
  end if;
  raise notice 'PASS: client delete set client_id null and kept % upload rows', v_kept;

  begin
    insert into public.tryon_uploads (user_id, client_id, image_id, is_mock)
    values (v_user, null, 'probe-after-delete-' || gen_random_uuid()::text, false);
    raise exception 'FAIL: deleting the client freed an upload slot';
  exception
    when others then
      if sqlerrm like '%UPLOAD_LIMIT_REACHED%' then
        raise notice 'PASS: client delete did not free an upload slot';
      else
        raise;
      end if;
  end;
end $$;

rollback;

-- If the block above errored, run rollback; before anything else.
-- Both numbers must be 0.
select
  (select count(*) from public.tryon_uploads where image_id like 'probe-%') as leaked_probe_uploads,
  (select count(*) from public.clients where id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') as leaked_probe_clients;
