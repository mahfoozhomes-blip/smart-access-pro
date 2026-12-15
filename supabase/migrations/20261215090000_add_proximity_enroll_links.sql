-- One-time shareable Web Bluetooth enrollment links live in app_records under
-- collection_name = 'proximityEnrollLinks'. Keep the allowed collection list in
-- sync and make sure proximityCredentials is present as well.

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
        'proximityCredentials',
        'proximityEnrollLinks',
        'accessEvents',
        'unlockCommands',
        'enrollmentCommands',
        'cameras',
        'invitations'
      ]::text[]
    )
  );
