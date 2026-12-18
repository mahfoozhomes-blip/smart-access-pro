-- Deletion verification fixes.
--
-- 1) A deleted profile or its last tenancy must also remove its one-time
--    Bluetooth pairing links (proximityEnrollLinks). Without this, dead links
--    stayed in app_records forever after the person was deleted.
-- 2) Deleting a tenancy row or a controller device row must clean up every
--    dependent row that has no foreign key, so a fresh database starts clean.
-- 3) Legacy tables still referenced profiles without ON DELETE actions, which
--    could block a profile delete if a legacy row existed.
-- 4) Remove existing orphan pairing links and invitations left behind by the
--    earlier manual user wipe.

create or replace function public.cascade_deleted_profile()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog, pg_temp
as $function$
declare
  tenant_has_other_member boolean := false;
begin
  -- Share keys issued to the person, or created for the person's account.
  delete from public.app_records
  where collection_name = 'invitations'
    and payload->>'recipientUserId' = old.id::text;

  -- RFID cards, fingerprint templates and Bluetooth proximity phones enrolled
  -- on the person's behalf.
  delete from public.app_records
  where collection_name in ('rfidCards', 'fingerprintRecords', 'proximityCredentials')
    and payload->>'assignedUserId' = old.id::text;

  -- One-time pairing links assigned to the person.
  delete from public.app_records
  where collection_name = 'proximityEnrollLinks'
    and payload->>'assignedUserId' = old.id::text;

  if old.tenant_id is not null then
    select exists (
      select 1
      from public.profiles other
      where other.tenant_id = old.tenant_id
        and other.id <> old.id
    )
    into tenant_has_other_member;

    -- The tenancy and its keys belong to the last member: only then are they
    -- removed, so deleting one member never drops another member's link.
    if not tenant_has_other_member then
      delete from public.app_records
      where collection_name = 'invitations'
        and (payload->>'tenantId' = old.tenant_id::text
             or payload->>'assignedUserId' = old.tenant_id::text);

      -- Credentials and pairing links linked to the tenancy (rather than a
      -- specific account) go with the last member too.
      delete from public.app_records
      where collection_name in ('rfidCards', 'fingerprintRecords', 'proximityCredentials')
        and payload->>'assignedUserId' = old.tenant_id::text;

      delete from public.app_records
      where collection_name = 'proximityEnrollLinks'
        and payload->>'assignedUserId' = old.tenant_id::text;

      delete from public.app_records
      where collection_name = 'tenants'
        and record_id = old.tenant_id;
    end if;
  end if;

  return old;
end;
$function$;

comment on function public.cascade_deleted_profile() is
  'Removes a deleted profile share keys, RFID cards, fingerprints, proximity credentials, pairing links and (for its last member) tenancy.';

drop trigger if exists profiles_cascade_access on public.profiles;
create trigger profiles_cascade_access
  after delete on public.profiles
  for each row
  execute function public.cascade_deleted_profile();

-- Clean rows that have no foreign key when a tenancy or controller record is
-- deleted directly. Deletes from other collections are a no-op (no recursion).
create or replace function public.cleanup_deleted_app_record()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog, pg_temp
as $function$
begin
  if old.collection_name = 'tenants' then
    delete from public.app_records
    where collection_name in ('rfidCards', 'fingerprintRecords', 'proximityCredentials', 'proximityEnrollLinks')
      and payload->>'assignedUserId' = old.record_id;
    delete from public.app_records
    where collection_name = 'invitations'
      and (payload->>'tenantId' = old.record_id
           or payload->>'recipientUserId' = old.record_id);
  elsif old.collection_name = 'devices' then
    delete from public.device_credentials
    where device_id = old.record_id;
    delete from public.app_records
    where collection_name in ('enrollmentCommands', 'unlockCommands', 'proximityEnrollLinks')
      and payload->>'deviceId' = old.record_id;
  end if;
  return old;
end;
$function$;

comment on function public.cleanup_deleted_app_record() is
  'Removes dependent rows when a tenancy or controller app_records row is deleted.';

drop trigger if exists app_records_delete_cleanup on public.app_records;
create trigger app_records_delete_cleanup
  after delete on public.app_records
  for each row
  execute function public.cleanup_deleted_app_record();

-- Legacy tables: a profile delete must never fail on a legacy foreign key.
do $legacy_fk$
begin
  if to_regclass('public.rfid_credentials') is not null then
    alter table public.rfid_credentials drop constraint if exists rfid_credentials_user_id_fkey;
    alter table public.rfid_credentials
      add constraint rfid_credentials_user_id_fkey
      foreign key (user_id) references public.profiles(id) on delete cascade;
  end if;
  if to_regclass('public.fingerprint_slots') is not null then
    alter table public.fingerprint_slots drop constraint if exists fingerprint_slots_user_id_fkey;
    alter table public.fingerprint_slots
      add constraint fingerprint_slots_user_id_fkey
      foreign key (user_id) references public.profiles(id) on delete cascade;
  end if;
  if to_regclass('public.access_events') is not null then
    alter table public.access_events drop constraint if exists access_events_user_id_fkey;
    alter table public.access_events
      add constraint access_events_user_id_fkey
      foreign key (user_id) references public.profiles(id) on delete set null;
  end if;
  if to_regclass('public.unlock_commands') is not null then
    alter table public.unlock_commands drop constraint if exists unlock_commands_requested_by_fkey;
    alter table public.unlock_commands
      add constraint unlock_commands_requested_by_fkey
      foreign key (requested_by) references public.profiles(id) on delete set null;
  end if;
end
$legacy_fk$;

-- Remove pairing links whose assignee no longer exists (profiles or tenancies).
delete from public.app_records l
where l.collection_name = 'proximityEnrollLinks'
  and coalesce(l.payload->>'assignedUserId', '') <> ''
  and not exists (
    select 1 from public.profiles p
    where p.id::text = l.payload->>'assignedUserId'
  )
  and not exists (
    select 1 from public.app_records t
    where t.collection_name = 'tenants'
      and t.record_id = l.payload->>'assignedUserId'
  );

-- Remove invitations whose recipient and tenancy both no longer exist.
delete from public.app_records i
where i.collection_name = 'invitations'
  and (coalesce(i.payload->>'tenantId', '') <> ''
       or coalesce(i.payload->>'recipientUserId', '') <> '')
  and not exists (
    select 1 from public.profiles p
    where p.id::text = coalesce(i.payload->>'recipientUserId', '')
  )
  and not exists (
    select 1 from public.app_records t
    where t.collection_name = 'tenants'
      and t.record_id = coalesce(i.payload->>'tenantId', '')
  );

notify pgrst, 'reload schema';
