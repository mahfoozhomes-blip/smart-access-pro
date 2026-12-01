-- Deleting a user must remove every access path it held, not just hide it.
--
-- Before this trigger, deleting a profile left its invitations in Share Key
-- ("This Tenant" / "All Links") and its RFID cards and fingerprints in Manage
-- RFID / Manage Fingerprints, so a deleted person stayed listed and their
-- credentials stayed usable. The cascade deletes those rows with the profile,
-- wherever the delete comes from (dashboard, admin, script).
--
-- SECURITY DEFINER so the cleanup cannot be blocked by app_records RLS when an
-- owner removes a person on another account's behalf.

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

  -- RFID cards and fingerprint templates enrolled on the person's behalf.
  delete from public.app_records
  where collection_name in ('rfidCards', 'fingerprintRecords')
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

      delete from public.app_records
      where collection_name in ('rfidCards', 'fingerprintRecords')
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
  'Removes a deleted profile''s share keys, RFID cards, fingerprints and (for its last member) tenancy.';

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
