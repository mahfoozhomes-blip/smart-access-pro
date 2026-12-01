-- The request-enrollment Edge Function stores pending enrollment commands in
-- app_records under collection_name = 'enrollmentCommands'. The production
-- check constraint omitted that collection, so every insert failed with 500.
--
-- This migration keeps all existing allowed collections and adds the missing one.

alter table public.app_records
  drop constraint if exists app_records_collection_name_check;

alter table public.app_records
  add constraint app_records_collection_name_check
  check (
    collection_name = any (
      array[
        'devices',
        'entrances',
        'floors',
        'tenants',
        'rfidCards',
        'fingerprintRecords',
        'accessEvents',
        'unlockCommands',
        'enrollmentCommands',
        'cameras',
        'invitations'
      ]::text[]
    )
  );
