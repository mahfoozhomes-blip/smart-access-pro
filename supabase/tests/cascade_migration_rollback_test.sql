-- Rollback-only smoke test for
-- supabase/migrations/20261218090000_cascade_links_devices_and_orphans.sql
--
-- Run this file through a wrapper that inserts the migration at the marker:
--   BEGIN;
--   <pre-checks>
--   <migration>
--   <fixtures and assertions>
--   ROLLBACK;
-- The script itself never commits.

create temp table test_baseline as
select
  (select count(*)
   from public.app_records a
   where a.collection_name = 'proximityEnrollLinks') as links_total,
  (select count(*)
   from public.app_records a
   where a.collection_name = 'proximityEnrollLinks'
     and coalesce(a.payload->>'assignedUserId', '') <> ''
     and not exists (
       select 1 from public.profiles p
       where p.id::text = a.payload->>'assignedUserId'
     )
     and not exists (
       select 1 from public.app_records t
       where t.collection_name = 'tenants'
         and t.record_id = a.payload->>'assignedUserId'
     )) as links_orphans,
  (select count(*)
   from public.app_records a
   where a.collection_name = 'invitations') as invites_total,
  (select count(*)
   from public.app_records a
   where a.collection_name = 'invitations'
     and (coalesce(a.payload->>'tenantId', '') <> ''
          or coalesce(a.payload->>'recipientUserId', '') <> '')
     and not exists (
       select 1 from public.profiles p
       where p.id::text = coalesce(a.payload->>'recipientUserId', '')
     )
     and not exists (
       select 1 from public.app_records t
       where t.collection_name = 'tenants'
         and t.record_id = coalesce(a.payload->>'tenantId', '')
     )) as invites_orphans;

create temp table test_log (msg text);

-- The hosted CLI refuses writes to the auth schema. Drop the profiles -> auth.users
-- foreign key only inside this rolled-back transaction so test profiles can be
-- inserted without auth users. ROLLBACK restores the constraint.
alter table public.profiles drop constraint if exists profiles_id_auth_users_fkey;

-- Probe the trigger as it exists in production before the migration runs.
-- This checks whether the live text/uuid compare fails on profile delete.
do $probe_live_trigger$
begin
  insert into public.profiles (id, email, full_name, display_name, role, status)
  values ('00000000-0000-4000-8000-000000000000',
          'cascade-probe@example.test',
          'Cascade Probe', 'Cascade Probe', 'tenant', 'pending');
  begin
    delete from public.profiles
    where id = '00000000-0000-4000-8000-000000000000';
    insert into test_log values ('OLD_LIVE_TRIGGER: profile delete succeeded');
  exception when others then
    insert into test_log values ('OLD_LIVE_TRIGGER: profile delete failed: ' || sqlerrm);
  end;
end
$probe_live_trigger$;

-- @@MIGRATION@@

-- 1) Orphan cleanup and object creation.
do $check_migration$
declare
  b test_baseline%rowtype;
  actual_links bigint;
  actual_invites bigint;
  actual_link_orphans bigint;
  actual_invite_orphans bigint;
begin
  select * into b from test_baseline;

  select count(*) into actual_links
  from public.app_records where collection_name = 'proximityEnrollLinks';
  select count(*) into actual_invites
  from public.app_records where collection_name = 'invitations';

  select count(*) into actual_link_orphans
  from public.app_records a
  where a.collection_name = 'proximityEnrollLinks'
    and coalesce(a.payload->>'assignedUserId', '') <> ''
    and not exists (select 1 from public.profiles p where p.id::text = a.payload->>'assignedUserId')
    and not exists (select 1 from public.app_records t where t.collection_name = 'tenants' and t.record_id = a.payload->>'assignedUserId');

  select count(*) into actual_invite_orphans
  from public.app_records a
  where a.collection_name = 'invitations'
    and (coalesce(a.payload->>'tenantId', '') <> '' or coalesce(a.payload->>'recipientUserId', '') <> '')
    and not exists (select 1 from public.profiles p where p.id::text = coalesce(a.payload->>'recipientUserId', ''))
    and not exists (select 1 from public.app_records t where t.collection_name = 'tenants' and t.record_id = coalesce(a.payload->>'tenantId', ''));

  if actual_links <> b.links_total - b.links_orphans then
    raise exception 'link cleanup mismatch: before=% orphans=% after=%', b.links_total, b.links_orphans, actual_links;
  end if;
  if actual_invites <> b.invites_total - b.invites_orphans then
    raise exception 'invitation cleanup mismatch: before=% orphans=% after=%', b.invites_total, b.invites_orphans, actual_invites;
  end if;
  if actual_link_orphans <> 0 or actual_invite_orphans <> 0 then
    raise exception 'orphans remain: links=% invitations=%', actual_link_orphans, actual_invite_orphans;
  end if;
  if to_regprocedure('public.cleanup_deleted_app_record()') is null then
    raise exception 'cleanup_deleted_app_record missing';
  end if;
  if not exists (
    select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where c.relname = 'app_records' and t.tgname = 'app_records_delete_cleanup' and not t.tgisinternal
  ) then
    raise exception 'app_records_delete_cleanup trigger missing';
  end if;
  raise notice 'MIGRATION_APPLY_OK links % -> % (orphans removed %), invitations % -> % (orphans removed %)',
    b.links_total, actual_links, b.links_orphans, b.invites_total, actual_invites, b.invites_orphans;
end
$check_migration$;

-- 2) Build two members of one tenancy, one device, one extra tenancy.
insert into public.profiles (id, email, full_name, display_name, role, status, tenant_id) values
  ('11111111-1111-4111-8111-111111111111', 'cascade-u1@example.test',
   'Cascade U1', 'Cascade U1', 'tenant', 'active', 'ten_test_tenant_a'),
  ('22222222-2222-4222-8222-222222222222', 'cascade-u2@example.test',
   'Cascade U2', 'Cascade U2', 'tenant', 'active', 'ten_test_tenant_a');

insert into public.app_records (collection_name, record_id, owner_uid, entrance_id, payload) values
  ('tenants', 'ten_test_tenant_a', null, null,
   '{"tenantId":"ten_test_tenant_a","fullName":"Cascade Tenant A"}'::jsonb),
  ('tenants', 'ten_test_tenant_b', null, null,
   '{"tenantId":"ten_test_tenant_b","fullName":"Cascade Tenant B"}'::jsonb),
  ('devices', 'dev_test_0001', null, null,
   '{"deviceId":"dev_test_0001","deviceName":"Cascade Device"}'::jsonb),
  -- member 1 rows
  ('rfidCards', 'card_u1', null, null, '{"cardId":"card_u1","assignedUserId":"11111111-1111-4111-8111-111111111111"}'::jsonb),
  ('fingerprintRecords', 'fp_u1', null, null, '{"recordId":"fp_u1","assignedUserId":"11111111-1111-4111-8111-111111111111"}'::jsonb),
  ('proximityCredentials', 'prox_u1', null, null, '{"proximityId":"prox_u1","assignedUserId":"11111111-1111-4111-8111-111111111111"}'::jsonb),
  ('proximityEnrollLinks', 'link_u1', null, null, '{"linkId":"link_u1","assignedUserId":"11111111-1111-4111-8111-111111111111"}'::jsonb),
  ('invitations', 'inv_u1', null, null, '{"invitationId":"inv_u1","recipientUserId":"11111111-1111-4111-8111-111111111111","tenantId":"ten_test_tenant_a"}'::jsonb),
  -- member 2 rows
  ('rfidCards', 'card_u2', null, null, '{"cardId":"card_u2","assignedUserId":"22222222-2222-4222-8222-222222222222"}'::jsonb),
  ('fingerprintRecords', 'fp_u2', null, null, '{"recordId":"fp_u2","assignedUserId":"22222222-2222-4222-8222-222222222222"}'::jsonb),
  ('proximityCredentials', 'prox_u2', null, null, '{"proximityId":"prox_u2","assignedUserId":"22222222-2222-4222-8222-222222222222"}'::jsonb),
  ('proximityEnrollLinks', 'link_u2', null, null, '{"linkId":"link_u2","assignedUserId":"22222222-2222-4222-8222-222222222222"}'::jsonb),
  ('invitations', 'inv_u2', null, null, '{"invitationId":"inv_u2","recipientUserId":"22222222-2222-4222-8222-222222222222","tenantId":"ten_test_tenant_a"}'::jsonb),
  -- tenancy A rows
  ('rfidCards', 'card_ta', null, null, '{"cardId":"card_ta","assignedUserId":"ten_test_tenant_a"}'::jsonb),
  ('fingerprintRecords', 'fp_ta', null, null, '{"recordId":"fp_ta","assignedUserId":"ten_test_tenant_a"}'::jsonb),
  ('proximityCredentials', 'prox_ta', null, null, '{"proximityId":"prox_ta","assignedUserId":"ten_test_tenant_a"}'::jsonb),
  ('proximityEnrollLinks', 'link_ta', null, null, '{"linkId":"link_ta","assignedUserId":"ten_test_tenant_a"}'::jsonb),
  ('invitations', 'inv_ta', null, null, '{"invitationId":"inv_ta","tenantId":"ten_test_tenant_a"}'::jsonb),
  -- device rows
  ('proximityEnrollLinks', 'link_dev', null, null, '{"linkId":"link_dev","assignedUserId":"ten_test_tenant_a","deviceId":"dev_test_0001"}'::jsonb),
  ('enrollmentCommands', 'cmd_enr_dev', null, null, '{"commandId":"cmd_enr_dev","deviceId":"dev_test_0001"}'::jsonb),
  ('unlockCommands', 'cmd_unlock_dev', null, null, '{"commandId":"cmd_unlock_dev","deviceId":"dev_test_0001"}'::jsonb),
  -- tenancy B rows for direct tenancy delete test
  ('proximityCredentials', 'prox_tb', null, null, '{"proximityId":"prox_tb","assignedUserId":"ten_test_tenant_b"}'::jsonb),
  ('proximityEnrollLinks', 'link_tb', null, null, '{"linkId":"link_tb","assignedUserId":"ten_test_tenant_b"}'::jsonb),
  ('rfidCards', 'card_tb', null, null, '{"cardId":"card_tb","assignedUserId":"ten_test_tenant_b"}'::jsonb),
  ('invitations', 'inv_tb', null, null, '{"invitationId":"inv_tb","tenantId":"ten_test_tenant_b"}'::jsonb),
  -- unrelated row that must survive device/tenant deletes
  ('proximityEnrollLinks', 'link_keep', null, null, '{"linkId":"link_keep","assignedUserId":"11111111-1111-4111-8111-111111111111"}'::jsonb);

insert into public.device_credentials (device_id, token_hash)
values ('dev_test_0001', 'test_hash');

insert into public.rfid_credentials (user_id, rfid_uid)
values ('11111111-1111-4111-8111-111111111111', 'TEST_RFID_UID');
insert into public.fingerprint_slots (user_id, slot_number)
values ('11111111-1111-4111-8111-111111111111', 999);
insert into public.access_events (user_id, access_method, result)
values ('11111111-1111-4111-8111-111111111111', 'test', 'ok');
insert into public.unlock_commands (requested_by)
values ('11111111-1111-4111-8111-111111111111');

-- 3) Device delete: removes credential, commands and links for the device.
delete from public.app_records
where collection_name = 'devices' and record_id = 'dev_test_0001';

do $check_device$
begin
  if exists (select 1 from public.device_credentials where device_id = 'dev_test_0001') then
    raise exception 'device_credentials row remains after device delete';
  end if;
  if exists (select 1 from public.app_records
             where collection_name in ('enrollmentCommands', 'unlockCommands', 'proximityEnrollLinks')
               and (record_id in ('cmd_enr_dev', 'cmd_unlock_dev', 'link_dev')
                    or payload->>'deviceId' = 'dev_test_0001')) then
    raise exception 'device child rows remain after device delete';
  end if;
  if not exists (select 1 from public.app_records where collection_name = 'proximityEnrollLinks' and record_id = 'link_keep') then
    raise exception 'device delete removed an unrelated link';
  end if;
  raise notice 'DEVICE_DELETE_OK';
end
$check_device$;

-- 4) Direct tenancy delete: removes credentials, links, cards and invitations.
delete from public.app_records
where collection_name = 'tenants' and record_id = 'ten_test_tenant_b';

do $check_tenant_delete$
begin
  if exists (select 1 from public.app_records
             where record_id in ('prox_tb', 'link_tb', 'card_tb', 'inv_tb')) then
    raise exception 'tenancy children remain after tenancy delete';
  end if;
  if exists (select 1 from public.app_records where collection_name = 'tenants' and record_id = 'ten_test_tenant_b') then
    raise exception 'tenancy row remains after delete';
  end if;
  raise notice 'DIRECT_TENANT_DELETE_OK';
end
$check_tenant_delete$;

-- 5) Delete first member of a two-member tenancy.
delete from public.profiles
where id = '11111111-1111-4111-8111-111111111111';

do $check_first_member$
begin
  if exists (select 1 from public.app_records
             where record_id in ('card_u1', 'fp_u1', 'prox_u1', 'link_u1', 'inv_u1', 'link_keep')) then
    raise exception 'deleted member 1 rows remain';
  end if;
  if not exists (select 1 from public.app_records where record_id in ('card_u2', 'fp_u2', 'prox_u2', 'link_u2', 'inv_u2')) then
    raise exception 'member 2 rows removed with member 1';
  end if;
  if (select count(*) from public.app_records
      where record_id in ('card_ta', 'fp_ta', 'prox_ta', 'link_ta', 'inv_ta')) <> 5 then
    raise exception 'tenancy rows removed before last member';
  end if;
  if not exists (select 1 from public.app_records where collection_name = 'tenants' and record_id = 'ten_test_tenant_a') then
    raise exception 'tenancy removed before last member';
  end if;
  if exists (select 1 from public.rfid_credentials where user_id = '11111111-1111-4111-8111-111111111111') then
    raise exception 'legacy rfid_credentials row remains';
  end if;
  if exists (select 1 from public.fingerprint_slots where user_id = '11111111-1111-4111-8111-111111111111') then
    raise exception 'legacy fingerprint_slots row remains';
  end if;
  if not exists (select 1 from public.access_events
                 where access_method = 'test' and user_id is null) then
    raise exception 'legacy access_events row was not kept with null user';
  end if;
  if not exists (select 1 from public.unlock_commands
                 where requested_by is null) then
    raise exception 'legacy unlock_commands row was not kept with null requester';
  end if;
  raise notice 'FIRST_MEMBER_DELETE_OK';
end
$check_first_member$;

-- 6) Delete last member: tenancy and tenancy-scoped rows must go too.
delete from public.profiles
where id = '22222222-2222-4222-8222-222222222222';

do $check_last_member$
begin
  if exists (select 1 from public.app_records
             where record_id in ('card_u2', 'fp_u2', 'prox_u2', 'link_u2', 'inv_u2')) then
    raise exception 'deleted member 2 rows remain';
  end if;
  if exists (select 1 from public.app_records
             where record_id in ('card_ta', 'fp_ta', 'prox_ta', 'link_ta', 'inv_ta')) then
    raise exception 'tenancy rows remain after last member delete';
  end if;
  if exists (select 1 from public.app_records
             where collection_name = 'tenants' and record_id = 'ten_test_tenant_a') then
    raise exception 'tenancy row remains after last member delete';
  end if;
  if (select count(*) from public.app_records
      where record_id in ('card_ta', 'fp_ta', 'prox_ta', 'link_ta', 'inv_ta')) <> 0 then
    raise exception 'tenancy rows remain after last member delete';
  end if;
  raise notice 'LAST_MEMBER_DELETE_OK';
end
$check_last_member$;

-- 7) Deleting a non-tenancy/device record must not cascade to other rows.
insert into public.app_records (collection_name, record_id, owner_uid, payload)
values ('proximityEnrollLinks', 'link_delete_one', null, '{"linkId":"link_delete_one","assignedUserId":"removed-person"}'::jsonb),
       ('proximityEnrollLinks', 'link_delete_two', null, '{"linkId":"link_delete_two","assignedUserId":"removed-person"}'::jsonb);
delete from public.app_records
where collection_name = 'proximityEnrollLinks' and record_id = 'link_delete_one';
do $check_no_cascade$
begin
  if not exists (select 1 from public.app_records
                 where collection_name = 'proximityEnrollLinks' and record_id = 'link_delete_two') then
    raise exception 'deleting one link removed another link';
  end if;
  raise notice 'NO_CASCADE_ON_LINK_DELETE_OK';
end
$check_no_cascade$;

-- 8) Re-run the relevant parts twice is not needed here; object creation uses
-- drop-if-exists and create-or-replace. The wrapper rolls back everything.
select 'ALL_CASCADE_TESTS_PASSED' as result,
       (select string_agg(msg, ' | ') from test_log) as live_trigger_probe;
