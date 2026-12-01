-- 1) auth.users -> profiles must cascade, so deleting a sign-in identity
--    permanently removes the app profile and everything the profile cleanup
--    trigger owns (share keys, RFID cards, fingerprints, last-member tenancy).
-- 2) Access logs are retained for exactly 28 days; a pg_cron job purges older
--    rows every day. The previous 30-day window and the per-owner 2,000-row cap
--    are removed so age is the only retention rule.
--
-- The foreign key is added NOT VALID so a pre-existing orphan profile (an app
-- row whose auth identity was already removed) cannot abort the migration.
-- Postgres still enforces a NOT VALID foreign key for new rows and still
-- cascades deletes of existing auth users. Validation is attempted afterwards
-- and skipped with a notice when orphan rows exist.

do $profile_cascade$
declare
  existing_fk record;
begin
  if to_regclass('public.profiles') is null then
    raise notice 'public.profiles does not exist; skipping auth.users cascade';
    return;
  end if;
  if to_regclass('auth.users') is null then
    raise notice 'auth.users does not exist; skipping profiles cascade';
    return;
  end if;

  -- Replace every single-column profiles.id foreign key that points at
  -- auth.users, whatever its name or current delete rule.
  for existing_fk in
    select c.conname
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    join pg_attribute a on a.attrelid = t.oid and a.attnum = c.conkey[1]
    where n.nspname = 'public'
      and t.relname = 'profiles'
      and c.contype = 'f'
      and c.confrelid = 'auth.users'::regclass
      and array_length(c.conkey, 1) = 1
      and a.attname = 'id'
  loop
    execute format('alter table public.profiles drop constraint %I', existing_fk.conname);
  end loop;

  alter table public.profiles
    drop constraint if exists profiles_id_auth_users_fkey;

  alter table public.profiles
    add constraint profiles_id_auth_users_fkey
    foreign key (id) references auth.users (id)
    on delete cascade
    not valid;
end
$profile_cascade$;

do $validate_cascade$
begin
  if to_regclass('public.profiles') is null then
    return;
  end if;
  if not exists (
    select 1
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public'
      and t.relname = 'profiles'
      and c.conname = 'profiles_id_auth_users_fkey'
  ) then
    return;
  end if;

  begin
    alter table public.profiles validate constraint profiles_id_auth_users_fkey;
  exception when foreign_key_violation then
    raise notice 'profiles has rows without an auth user; cascade is active but the constraint stays NOT VALID';
  end;
end
$validate_cascade$;

-- Retention function: 28 days for access logs, no row-count trimming, and no
-- change to users, credentials, entrances, cameras, devices, floors, tenants or
-- invitations. Only the scheduler (postgres) may execute it.
create or replace function public.cleanup_expired_data()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_catalog, pg_temp
as $function$
declare
  access_logs_deleted bigint := 0;
  command_rows_deleted bigint := 0;
  enrollment_rows_deleted bigint := 0;
  legacy_events_deleted bigint := 0;
  legacy_commands_deleted bigint := 0;
begin
  -- Access logs: exactly 28 days. updated_at is written on every insert and is
  -- the same moment as the event timestamp, so only age decides deletion.
  delete from public.app_records
  where collection_name = 'accessEvents'
    and updated_at < now() - interval '28 days';
  get diagnostics access_logs_deleted = row_count;

  -- Remote-unlock commands are only useful while pending or just after the
  -- controller acknowledges them. Terminal rows older than 7 days are safe to
  -- remove; pending rows are stale after 2 days because commands expire in
  -- minutes.
  delete from public.app_records
  where collection_name = 'unlockCommands'
    and (
      (
        coalesce(payload->>'status', '') in ('acknowledged', 'failed', 'expired', 'completed')
        and updated_at < now() - interval '7 days'
      )
      or (
        coalesce(payload->>'status', '') = 'pending'
        and updated_at < now() - interval '2 days'
      )
    );
  get diagnostics command_rows_deleted = row_count;

  -- Enrollment/deletion commands follow the same rule with a shorter window.
  delete from public.app_records
  where collection_name = 'enrollmentCommands'
    and (
      (
        coalesce(payload->>'status', '') in ('completed', 'failed', 'expired', 'cancelled')
        and updated_at < now() - interval '3 days'
      )
      or (
        coalesce(payload->>'status', '') = 'pending'
        and updated_at < now() - interval '2 days'
      )
    );
  get diagnostics enrollment_rows_deleted = row_count;

  -- Legacy tables from the first schema. They are not read by the PWA, but
  -- keeping them bounded avoids surprises if they are ever queried again.
  if to_regclass('public.access_events') is not null then
    delete from public.access_events
    where event_time < now() - interval '28 days';
    get diagnostics legacy_events_deleted = row_count;
  end if;

  if to_regclass('public.unlock_commands') is not null then
    delete from public.unlock_commands
    where created_at < now() - interval '7 days';
    get diagnostics legacy_commands_deleted = row_count;
  end if;

  return jsonb_build_object(
    'ran_at', now(),
    'access_logs_deleted', access_logs_deleted,
    'unlock_commands_deleted', command_rows_deleted,
    'enrollment_commands_deleted', enrollment_rows_deleted,
    'legacy_events_deleted', legacy_events_deleted,
    'legacy_commands_deleted', legacy_commands_deleted
  );
end;
$function$;

comment on function public.cleanup_expired_data() is
  'Deletes access logs older than exactly 28 days plus expired command rows. Never touches users, credentials, entrances, cameras, devices, floors, tenants or invitations.';

revoke all on function public.cleanup_expired_data() from public;
revoke all on function public.cleanup_expired_data() from anon;
revoke all on function public.cleanup_expired_data() from authenticated;

-- Daily pg_cron job (03:15 UTC). Rescheduled idempotently so the 28-day rule is
-- active even on a database that already ran the older 30-day migration.
create extension if not exists pg_cron with schema pg_catalog;

do $schedule$
begin
  if exists (select 1 from cron.job where jobname = 'smart-access-retention') then
    perform cron.unschedule('smart-access-retention');
  end if;
  perform cron.schedule(
    'smart-access-retention',
    '15 3 * * *',
    'select public.cleanup_expired_data();'
  );
end;
$schedule$;

notify pgrst, 'reload schema';
