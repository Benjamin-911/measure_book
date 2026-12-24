-- Try-on lockdown checks. Run in the Supabase SQL editor AFTER schema-tryons.sql.
-- The whole script rolls back. It does not leave rows.
--
-- This session is the SQL editor role, not an end user, so auth.uid() is null.
-- A passing limit check therefore proves the per-account count uses NEW.user_id.
-- A passing update check proves the freeze trigger does not depend on role.

begin;

do $$
declare
  v_user uuid;
  v_client uuid;
  v_existing integer;
  v_global integer;
  v_needed integer;
  v_id uuid;
  i integer;
begin
  if auth.uid() is not null then
    raise exception 'FAIL: auth.uid() is set (%). Run this in the SQL editor, not as an end user.', auth.uid();
  end if;
  raise notice 'PASS: auth.uid() is null in this session';

  select c.user_id, c.id
    into v_user, v_client
  from public.clients c
  limit 1;

  if v_user is null then
    raise exception 'FAIL: no client row. Add a client, then run this again.';
  end if;

  select count(*) into v_existing
  from public.tryons
  where user_id = v_user and is_mock = false;

  select count(*) into v_global
  from public.tryons
  where is_mock = false;

  v_needed := greatest(0, 15 - v_existing);

  if v_needed > 0 and (70 - v_global) < v_needed then
    raise exception 'FAIL: not enough global room to fill this account to 15 (account %, global %). Free a non-mock row and retry.', v_existing, v_global;
  end if;

  for i in 1 .. v_needed loop
    insert into public.tryons (user_id, client_id, title, status, is_mock)
    values (v_user, v_client, 'limit probe', 'pending', false);
  end loop;

  begin
    insert into public.tryons (user_id, client_id, title, status, is_mock)
    values (v_user, v_client, 'over limit', 'pending', false);
    raise exception 'FAIL: insert past 15 succeeded while auth.uid() is null. The limit is not counting NEW.user_id.';
  exception
    when others then
      if sqlerrm like '%TRYON_LIMIT_REACHED%' then
        raise notice 'PASS: per-account limit fired for NEW.user_id (%) while auth.uid() is null', v_user;
      else
        raise;
      end if;
  end;

  insert into public.tryons (user_id, client_id, title, status, is_mock, result_path)
  values (
    v_user,
    v_client,
    'freeze probe',
    'success',
    true,
    v_user::text || '/' || v_client::text || '/freeze-probe'
  )
  returning id into v_id;

  begin
    update public.tryons
      set error_message = 'should be rejected'
    where id = v_id;
    raise exception 'FAIL: update of a finished row succeeded';
  exception
    when others then
      if sqlerrm like '%TRYON_ALREADY_FINISHED%' then
        raise notice 'PASS: finished-row update was rejected';
      else
        raise;
      end if;
  end;
end $$;

rollback;

-- If the block above errored, run rollback; before anything else.
-- Every number here must be 0.
select
  (select count(*) from public.tryons
    where title in ('limit probe', 'over limit', 'freeze probe')) as leaked_probe_rows,
  (select count(*) from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'tryons'
      and grantee in ('anon', 'authenticated', 'public')
      and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')) as write_grants,
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'tryons'
      and cmd in ('INSERT', 'UPDATE', 'DELETE', 'ALL')) as write_policies,
  (select count(*) from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname in (
        'Users can upload own tryon results',
        'Users can update own tryon results'
      )) as storage_write_policies;
