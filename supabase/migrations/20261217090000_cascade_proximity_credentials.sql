-- Deleting a user must also remove the Bluetooth proximity credentials linked
-- to that account or (for the last member) to its tenancy. The controller is
-- cleaned through the entrance tombstone + delete command queued by the app and
-- by the heartbeat cleanup queue; this trigger makes the database cascade
-- complete even when a delete comes from an admin script or another client.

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
    and payload->>'recipientUserId' = old.id;

  -- RFID cards, fingerprint templates and Bluetooth proximity phones enrolled
  -- on the person's behalf.
  delete from public.app_records
  where collection_name in ('rfidCards', 'fingerprintRecords', 'proximityCredentials')
    and payload->>'assignedUserId' = old.id;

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
        and payload->>'tenantId' = old.tenant_id;

      -- Credentials linked to the tenancy (rather than a specific account) go
      -- with the last member too.
      delete from public.app_records
      where collection_name in ('rfidCards', 'fingerprintRecords', 'proximityCredentials')
        and payload->>'assignedUserId' = old.tenant_id;

      delete from public.app_records
      where collection_name = 'tenants'
        and record_id = old.tenant_id;
    end if;
  end if;

  return old;
end;
$function$;

comment on function public.cascade_deleted_profile() is
  'Removes a deleted profile share keys, RFID cards, fingerprints, proximity credentials and (for its last member) tenancy.';

do $trigger$
begin
  if to_regclass('public.profiles') is null or to_regclass('public.app_records') is null then
    raise notice 'profiles/app_records missing; skipping cascade trigger';
    return;
  end if;

  drop trigger if exists profiles_cascade_access on public.profiles;
  create trigger profiles_cascade_access
  after delete on public.profiles
  for each row
  execute function public.cascade_deleted_profile();
end
$trigger$;
