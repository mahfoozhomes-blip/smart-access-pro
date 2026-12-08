-- Fast delivery path for remote unlock.
--
-- device-heartbeat asks, on every poll, for the pending remote-unlock command of
-- one device:
--
--   where collection_name = 'unlockCommands'
--     and payload->>'deviceId' = $1
--     and payload->>'status'   = 'pending'
--   order by updated_at
--   limit 5
--
-- Neither payload expression is indexed, so that read had to scan the whole
-- unlockCommands share of app_records on every poll (every 250 ms per
-- controller). This partial index keeps the scan to the handful of rows that
-- are genuinely pending; terminal commands fall out of the index, so it stays
-- small however much history is retained.
--
-- It only covers rows whose status is still 'pending', which is exactly the set
-- the heartbeat claim can act on. No table, column, row or policy changes.

create index if not exists app_records_pending_unlock_command_idx
  on public.app_records (updated_at)
  where collection_name = 'unlockCommands'
    and payload ->> 'status' = 'pending';

-- The same shape is used when the controller polls for an enrollment/deletion
-- command, which is not latency critical but shares the collection scan on a
-- busy database.
create index if not exists app_records_pending_enrollment_command_idx
  on public.app_records (updated_at)
  where collection_name = 'enrollmentCommands'
    and payload ->> 'status' = 'pending';

-- Make the new indexes available to PostgREST's planner statistics immediately.
analyze public.app_records;

notify pgrst, 'reload schema';
