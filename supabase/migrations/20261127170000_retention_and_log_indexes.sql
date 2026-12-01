-- Retention, log cleanup and query indexes for the free tier.
--
-- Safety: the cleanup function only ever deletes rows from the three
-- append-only collections below. It never touches profiles (users), rfidCards,
-- fingerprintRecords, entrances, cameras, devices, floors, tenants or
-- invitations, so enrolled access data cannot be removed by a scheduled run.

-- Newest-first reads and the cleanup scans both start with collection_name.
create index if not exists app_records_collection_updated_idx
  on public.app_records (collection_name, updated_at desc);

-- Device heartbeats and RLS checks filter credentials by owner + collection.
create index if not exists app_records_collection_owner_idx
  on public.app_records (collection_name, owner_uid);

create or replace function public.cleanup_expired_data()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_catalog, pg_temp
as $function$
declare
  access_logs_deleted bigint := 0;
  access_logs_trimmed bigint := 0;
  command_rows_deleted bigint := 0;
  enrollment_rows_deleted bigint := 0;
  legacy_events_deleted bigint := 0;
  legacy_commands_deleted bigint := 0;
begin
  -- Access logs: keep 30 days, then cap each owner at the newest 2000 rows.
  -- Partitioning by owner means one busy account cannot evict another
  -- account's logs; the app's newest-first fetch cap matches this limit.
  delete from public.app_records
  where collection_name = 'accessEvents'
    and updated_at < now() - interval '30 days';
  get diagnostics access_logs_deleted = row_count;

  delete from public.app_records target
  using (
    select ctid
    from (
      select ctid, row_number() over (
        partition by owner_uid
        order by updated_at desc, record_id desc
      ) as row_number
      from public.app_records
      where collection_name = 'accessEvents'
    ) ranked
    where ranked.row_number > 2000
  ) excess
  where target.ctid = excess.ctid;
  get diagnostics access_logs_trimmed = row_count;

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
    where event_time < now() - interval '30 days';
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
    'access_logs_trimmed', access_logs_trimmed,
    'unlock_commands_deleted', command_rows_deleted,
    'enrollment_commands_deleted', enrollment_rows_deleted,
    'legacy_events_deleted', legacy_events_deleted,
    'legacy_commands_deleted', legacy_commands_deleted
  );
end;
$function$;

comment on function public.cleanup_expired_data() is
  'Deletes only expired access logs and terminal/pending command rows. Never touches users, credentials, entrances, cameras, devices, floors, tenants or invitations.';

-- Only the scheduler (postgres) may run maintenance. Do not expose this as an
-- authenticated RPC.
revoke all on function public.cleanup_expired_data() from public;
revoke all on function public.cleanup_expired_data() from anon;
revoke all on function public.cleanup_expired_data() from authenticated;

-- One atomic delete for the logs page. Security invoker keeps the existing
-- row-level security in force, and the hard-coded collection means this RPC
-- can never touch cameras, users, credentials or any other collection.
create or replace function public.delete_access_events(p_ids text[])
returns setof text
language sql
security invoker
set search_path = public, pg_catalog, pg_temp
as $function$
  delete from public.app_records
  where collection_name = 'accessEvents'
    and record_id = any (p_ids)
  returning record_id;
$function$;

revoke all on function public.delete_access_events(text[]) from public;
revoke all on function public.delete_access_events(text[]) from anon;
grant execute on function public.delete_access_events(text[]) to authenticated;

-- Make the new RPC visible to PostgREST immediately in hosted projects.
notify pgrst, 'reload schema';

create extension if not exists pg_cron with schema pg_catalog;

do $schedule$
begin
  if exists (select 1 from cron.job where jobname = 'smart-access-retention') then
    perform cron.unschedule('smart-access-retention');
  end if;
  -- Daily at 03:15 UTC (08:45 Asia/Kolkata). pg_cron runs in the database
  -- timezone, which is UTC on Supabase.
  perform cron.schedule(
    'smart-access-retention',
    '15 3 * * *',
    'select public.cleanup_expired_data();'
  );
end;
$schedule$;
