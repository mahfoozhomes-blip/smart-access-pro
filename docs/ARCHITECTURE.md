# Mahfooz Homes — Architecture & Maintenance Report

**Last updated:** 2026-12-01 (revision 2 — post-rebrand, post-cleanup)
**Product name:** Mahfooz Homes
**Live Supabase project:** `smart-access-pro` — ref `bdzkiufnstmtqpbiahiv`
**Status:** production-ready for hosting; all four Edge Functions are deployed and
match this repository.

This is the single source of truth for how the system is built. Where a fact could
not be verified from the repository or the live project, it is marked
**⚠ unverified** instead of being assumed.

> **Naming note.** The user-facing product, PWA metadata, page titles and the logo
> are **Mahfooz Homes**. The Supabase project, the npm package name
> (`package.json` → `smart-access-pro`), the demo e-mail domain
> (`@smartaccess.pro`) and the legacy Firebase files still use the old identifier.
> Those are data/identifiers, not visible brand labels, and were deliberately left
> unchanged (see §11, item 14).

---

## 1. What the system is

A progressive web app for building entrance control, branded **Mahfooz Homes**:

- ESP32-S3 controllers drive the relay, RC522 RFID reader and R307S fingerprint
  sensor. They keep working offline; the cloud is only needed for remote actions
  and logging.
- The PWA is used by an **owner** (and optionally family/parent accounts) to
  manage entrances, controllers, cameras, tenancies, credentials and invitations,
  and by **tenants/guests** to view their own access.
- A **share key** (invitation link) lets a tenant without an account open the door
  from a browser link, still subject to server-side permission checks.
- Demo mode runs the entire UI against `localStorage` with clearly labelled
  sample data and no backend at all.

### Stack

| Layer | Technology |
| --- | --- |
| UI | React 18, React Router 6, Tailwind CSS 3, Vite 5, TypeScript 5 |
| Auth | Supabase Auth (email + password) |
| Database | Supabase Postgres via PostgREST (RLS enforced) |
| Server logic | 4 Supabase Edge Functions (Deno) |
| Scheduled jobs | `pg_cron` (`smart-access-retention`) |
| PWA | `public/sw.js` (static precache only), `manifest.webmanifest` |
| Brand assets | `public/logo.png` + PNG icon set (192 / 512 / maskable 512) |
| Legacy (not used at runtime) | Firebase Auth/Firestore/Functions/Hosting source: `functions/`, `firestore.rules`, `firebase.json` |

Automated tests: `src/lib/permissions.test.ts`, `src/lib/unlock.test.ts`,
`src/lib/credentials.test.ts` (44 tests).

---

## 2. Repository map (after cleanup)

```
index.html                     PWA entry, manifest + PNG icon links, fonts
vite.config.ts                 dev server, /__lan-origin helper, build config
tailwind.config.js             design tokens
package.json                   scripts + deps (npm/package-lock.json is authoritative)
firebase.json                  legacy hosting config (headers, rewrites)
firestore.rules / .indexes     legacy Firebase rules (deny-by-default)
database.rules.json            legacy RTDB rules (deny-all)
functions/                     legacy Firebase Cloud Functions source (TypeScript)
  src/*.ts                     build output (lib/) and node_modules/ are not kept
public/
  logo.png                     Mahfooz Homes mark — 512×512 RGBA, transparent interior
  icon-192.png                 favicon, apple-touch-icon, manifest "any"
  icon-512.png                 manifest "any" (same artwork as logo.png)
  icon-maskable-512.png        manifest "maskable", solid #0b1526 with 400 px safe-zone badge
  sw.js                        service worker: static shell + offline page
  offline.html                 offline fallback
  manifest.webmanifest         name/short_name = "Mahfooz Homes", shortcuts
  images/*.jpg                 login, dashboard and camera artwork
src/
  App.tsx                      routes + auth and permission guards
  main.tsx                     React root, service-worker registration
  index.css                    Tailwind layers + ambient background
  state/AppProvider.tsx        auth session, data load, mutations, expiry sweep
  services/
    index.ts                   picks Demo or Supabase repository
    demoRepository.ts          localStorage-backed repository (demo mode)
    supabaseRepository.ts      profiles + app_records adapter
    repository.ts              Repository interface + collection/id map
    unlockService.ts           remote unlock, enrollment, credential delete flows
    tenantLink.ts              share-key session/unlock/status client
    deviceApi.ts               legacy Firebase device API client (disabled path)
  lib/
    env.ts                     all VITE_* configuration
    supabaseClient.ts          browser Supabase client (publishable key only)
    firebaseClient.ts          legacy Firebase client (only for deviceApi)
    permissions.ts             single role/permission matrix
    access.ts                  tenancy access-window helpers
    unlock.ts                  command state machine (TTL, ack, replay)
    scope.ts                   role-scoped filtering helpers
    credentials.ts, events.ts, format.ts, presence.ts, go2rtc.ts, lanOrigin.ts
    types.ts                   all domain types
  pages/                       Login, Dashboard, RemoteAccess, Cameras, AccessEvents,
                               Devices, Fingerprints, RfidCards, Tenants,
                               Invitations, InviteAccept, TenantLinkAccess, Settings
  components/                  Icon (BrandMark reads /logo.png), ui design system,
                               SelectAllCheckbox, CredentialUserPicker, layout/AppShell
  data/demoSeed.ts             labelled demo dataset
  hooks/                       install prompt, service-worker update
supabase/
  config.jsonc                 local dev + function entrypoints and flags
  migrations/*.sql             schema hardening, retention, cascade logic
  functions/
    request-unlock/index.ts
    request-enrollment/index.ts
    tenant-link/index.ts
    device-heartbeat/index.ts
docs/                          this report + protocol/camera/firmware/testing notes
```

**Deleted in earlier cleanups** (see §12): superseded `.bak`/`.backup` files,
`.backups/`, `supabase-migration-backup-*`, `tmp/` scratch scripts, the unused
`src/services/firestoreRepository.ts`, the unused
`src/components/MethodBadge.tsx`, the old `public/icon.svg` /
`public/icon-maskable.svg`, and a ~155 MB firmware build cache.

---

## 3. Runtime architecture and flows

### 3.1 Read path

```
Browser (PWA)
  └─ supabase-js ──► PostgREST ──► Postgres (RLS)
       profiles            one row per auth user
       app_records         JSON envelope for everything else
```

`AppProvider` signs in, reads the caller's `profiles` row, then loads each
collection through `SupabaseRepository.getAll()`. Access events are fetched
newest-first; every other collection is fetched whole (bounded by retention jobs
and building size).

### 3.2 Remote unlock (signed-in user)

```
User taps Unlock
  └─► POST /functions/v1/request-unlock  (Bearer access token)
        ├─ auth.getUser()                     verify session
        ├─ profiles                            active + role/permission
        ├─ tenants                             status + validFrom/validUntil
        ├─ devices                             entrance, online, capability
        ├─ unlockCommands (last 60 s)          rate limit 5/min/user
        └─ INSERT unlockCommands (pending, 20 s TTL)
  ◄─ commandId, expiresAt
User's browser polls app_records/unlockCommands for status
ESP32 heartbeat  ─► device-heartbeat ─► returns command, records ACK
User's browser writes the accessEvents row for its own unlock attempt
```

`unlockService.warmUnlockFunction()` sends an unauthenticated `OPTIONS` request
from the dashboard to hide cold-start latency; the function answers before any DB
work. The UI only reports success after the controller acknowledges
(`status = acknowledged`). If the command times out but the device heartbeat
reports the relay fired after the request, the outcome is `failed` with
`errorCode = controller-unlocked-ack-missing`.

Polling detail: `pollForAcknowledgement()` checks every 40 ms until the command
expiry plus a 6 s grace window, and also watches `devices.lastReportedLockState`
as an independent hardware signal (relay observed → 2 s grace for the ACK row).

### 3.3 Share-key unlock (tenant link, no account)

```
/invite/:token  ─► POST tenant-link { action: "session" }
                    validate token, invitation window, uses, tenancy, device
                ─► POST tenant-link { action: "unlock" }
                    re-validate everything, rate 5/min per invitation,
                    INSERT unlockCommands + accessEvents (server-side)
                ─► POST tenant-link { action: "status", commandId }
                    read command owned by this invitation; finalise event
```

`tenant-link` requires **no** user session and runs entirely with the service
role, so every check must be — and is — re-derived from the database on each call.
`src/services/tenantLink.ts` is the browser client; the page is
`src/pages/TenantLinkAccess.tsx`.

### 3.4 Controller heartbeat

```
ESP32 ── POST /functions/v1/device-heartbeat   header: x-device-token
          ├─ SHA-256(token) vs device_credentials.token_hash (constant-time)
          ├─ update devices telemetry (status, lastSeen, lock state, firmware)
          ├─ return pending unlock/enrollment commands for its entrance
          ├─ record ACKs, re-check requester profile + tenancy at delivery time
          ├─ upsert controller inventory into rfidCards / fingerprintRecords
          └─ insert accessEvents uploaded by the device (batched)
```

`device-heartbeat` is the only endpoint that can move hardware state without a
user session, and it is gated by the device token hash, not by a session.

### 3.5 Credential enrollment / deletion (signed-in user)

`performEnrollment()` and `performCredentialDelete()` invoke
`request-enrollment`, then poll the `enrollmentCommands` row until
`completed` / `failed` / `expired`. Credential commands are serialised through a
shared queue with a 1.2 s minimum gap and up to 4 retries honouring
`Retry-After`, so a bulk delete cannot trip the per-user limiter. The website
record is only removed after the controller confirms; the R307S template and the
card list live on the device.

---

## 4. Data model

### 4.1 `public.profiles` — identity and permissions

One row per Supabase Auth user (`profiles.id` = `auth.users.id`).

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid, PK | FK → `auth.users(id)` `ON DELETE CASCADE` |
| `email` | text | display only; never used for authorisation |
| `display_name`, `full_name` | text | `display_name` preferred |
| `phone` | text | optional |
| `role` | text | `owner` \| `parent` \| `tenant` \| `guest` |
| `status` | text | `active` gates every backend action |
| `entrance_ids` | text[] | `['*']` or explicit entrance ids |
| `camera_ids` | text[] | camera scope |
| `extra_permissions` | text[] | e.g. `credentials.manage`, `device.remoteUnlock` |
| `remote_unlock_enabled` | boolean | per-account Remote switch (non-owner) |
| `tenant_id` | text | soft link to `app_records.tenants.record_id` (`ten_…`) |
| `is_demo` | boolean | demo flag |
| `created_at` | timestamptz | |

### 4.2 `public.app_records` — the JSON envelope

One generic table holds every non-profile entity:

| Column | Type | Notes |
| --- | --- | --- |
| `collection_name` | text | constrained to the allowed list below |
| `record_id` | text | entity id (`esp32-main`, `ten_…`, `cmd_…`) |
| `owner_uid` | uuid/text | owning account — the tenancy isolation key |
| `entrance_id` | text | denormalised for scoping and lookups |
| `payload` | jsonb | the full domain object (camelCase, as in `src/lib/types.ts`) |
| `updated_at` | timestamptz | written on every insert/update; drives retention |

Primary key / upsert target: `(collection_name, record_id)`.
Allowed `collection_name` values (enforced by `app_records_collection_name_check`):
`devices`, `entrances`, `floors`, `tenants`, `rfidCards`, `fingerprintRecords`,
`accessEvents`, `unlockCommands`, `enrollmentCommands`, `cameras`, `invitations`.
The client-side `CollectionName` type also lists `users` (demo-mode only), so it
never reaches the table.

Indexes (`supabase/migrations/20261127170000_retention_and_log_indexes.sql`):
`app_records_collection_updated_idx (collection_name, updated_at desc)` and
`app_records_collection_owner_idx (collection_name, owner_uid)`.

**Important:** there are no foreign keys inside `payload`. Referential integrity is
maintained by application code and by the `cascade_deleted_profile()` trigger, not
by the database. That is the main structural difference from a normalised schema
and the reason the cascade trigger exists.

### 4.3 Relationships (logical, not FK-enforced)

```
auth.users 1 ──── 1 profiles            (FK, ON DELETE CASCADE)

profiles.id ──────────────┬── owner_uid of every app_records row it created
                          ├── app_records.invitations.payload.recipientUserId
                          ├── rfidCards / fingerprintRecords.payload.assignedUserId
                          └── profiles.tenant_id ──► app_records.tenants.record_id

app_records.tenants.record_id ◄── invitations.payload.tenantId
                              ◄── rfidCards/fingerprintRecords.payload.assignedUserId
                              ◄── profiles.tenant_id

app_records.entrances.record_id ◄── devices.payload.entranceId
                                ◄── cameras.payload.entranceId
                                ◄── tenants.payload.entranceId
                                ◄── app_records.entrance_id (denormalised)

app_records.devices.record_id ◄── unlockCommands.payload.deviceId
                              ◄── enrollmentCommands.payload.deviceId
                              ◄── accessEvents.payload.deviceId

app_records.invitations.record_id ◄── unlockCommands.payload.linkInvitationId
                                  ◄── accessEvents.payload.tenantId / userId
```

### 4.4 Key payloads

- **devices**: `deviceId`, `deviceName`, `entranceId`, `status`, `lastSeen`,
  `lastReportedLockState`, `lockStateReportedAt`, `unlockDurationMs`,
  `capabilities{rfid,fingerprint,remoteUnlock,rfidEnrollment,fingerprintEnrollment}`,
  `firmwareVersion`.
- **unlockCommands**: `commandId`, `deviceId`, `entranceId`, `requestedBy`
  (profile uuid or `link:<invitationId>`), `requestedByName`, `status`
  (`pending|acknowledged|failed|expired`), `requestedAt`, `expiresAt` (+20 s),
  `acknowledgedAt`, `result`, `errorCode`, `unlockDurationMs`, optional
  `linkInvitationId` + `eventId`.
- **enrollmentCommands**: same envelope plus `kind` (`rfid|fingerprint`), `action`
  (`enroll|delete|clear`), `label`, `uid`, `sensorTemplateId`, TTL 120 s.
- **accessEvents**: `eventId`, `deviceId`, `entranceId`, `userId`, `userName`,
  `credentialType`, `credentialReference`, `eventType`, `result`
  (`granted|denied|info`), `timestamp`, `source`, `note`.
- **invitations**: `invitationId`, `token`, `tenantId`, `recipientUserId`,
  `tenantName`, `entranceId`, `permissionLevel` (`remote-unlock` only for door
  control), `validFrom`, `validUntil`, `noExpiry`, `maxUses`, `uses`, `status`,
  `suspendedForAccess`.
- **tenants**: `tenantId`, `fullName`, `entranceId`, `floorId`, `status`,
  `validFrom`, `validUntil`, `noExpiry`, `permissions{remoteUnlock,cameraIds}`.

### 4.5 Legacy tables

`device_credentials` (device token hashes) and `shared_keys` predate the current
schema. Both have RLS enabled and **no policies**, so they are unreachable through
the Data API; `device-heartbeat` reads `device_credentials` with the service role.
`access_events` and `unlock_commands` also exist from the first schema and are
bounded by the retention job but no longer read by the app.

---

## 5. Database logic: triggers, functions, retention

All of the following are versioned in `supabase/migrations/`:

| Migration | Purpose |
| --- | --- |
| `20261127133000_allow_enrollment_commands.sql` | adds `enrollmentCommands` to the allowed collection list |
| `20261127170000_retention_and_log_indexes.sql` | log indexes, `cleanup_expired_data()`, `delete_access_events()`, pg_cron schedule |
| `20261129010000_allow_owner_profile_delete.sql` | owner-only `profiles` DELETE policy |
| `20261129020000_cascade_user_delete.sql` | `profiles` → `auth.users` cascade + profile cleanup trigger |
| `20261129030000_cascade_tenant_credentials.sql` | last-member tenancy credential cleanup |
| `20261130050000_profile_cascade_and_28_day_access_logs.sql` | cascade rewrite (NOT VALID + validate) and the 28-day access-log rule |

### 5.1 Profile cascade

`profiles_id_auth_users_fkey` — `profiles.id → auth.users(id) ON DELETE CASCADE`
(added `NOT VALID` so pre-existing orphan profiles cannot abort the migration;
Postgres still enforces it for new rows and validates when possible).

`profiles_cascade_access` — `AFTER DELETE ON public.profiles`, executes
`cascade_deleted_profile()` (SECURITY DEFINER, pinned `search_path`). It removes:

1. `invitations` where `payload->>'recipientUserId' = old.id`;
2. `rfidCards` / `fingerprintRecords` where `payload->>'assignedUserId' = old.id`;
3. if the person was the **last** member of their tenancy: the tenancy's
   invitations, credentials assigned to the tenancy id, and the `tenants` row.

### 5.2 `handle_new_user()` and `is_staff()`

SECURITY DEFINER helpers present in the hosted database. The security advisor
reports them as executable by `anon`/`authenticated` (see §11, item 3). They are
not part of this repository's migrations.

### 5.3 Retention (`cleanup_expired_data`)

- SECURITY DEFINER, `EXECUTE` revoked from `public`, `anon`, `authenticated`; only
  the scheduler runs it. Returns a `jsonb` summary of row counts.
- Schedule: `pg_cron` job `smart-access-retention`, daily **03:15 UTC**
  (`15 3 * * *`), rescheduled idempotently by the migration.
- Deletes: `accessEvents` older than **28 days** (age is the only rule — the
  older 30-day + 2,000-rows-per-owner cap was removed); terminal `unlockCommands`
  older than 7 days and pending ones older than 2 days; `enrollmentCommands` with
  a 3-day terminal window and the same 2-day pending window; legacy
  `access_events` / `unlock_commands` beyond their windows.
- Never touches profiles, credentials, entrances, cameras, devices, floors,
  tenants or invitations.

### 5.4 `delete_access_events(p_ids text[])`

SECURITY INVOKER SQL function, hard-coded to `collection_name = 'accessEvents'`,
`EXECUTE` granted to `authenticated` only. RLS still applies, so a user can only
delete rows they could already see. Used by "Select All → Delete" on the access
log page so a bulk delete is one statement.

---

## 6. Row Level Security

### 6.1 What is verified

Measured against the live project with the **publishable (anon) key**:

| Probe | Result |
| --- | --- |
| `GET /rest/v1/profiles` | `200 []` — RLS filters every row |
| `GET /rest/v1/app_records` | `200 []` |
| `POST /rest/v1/profiles` | `401 / 42501 new row violates row-level security policy` |
| `POST /rest/v1/app_records` | `401 / 42501 new row violates row-level security policy` |
| `POST /rest/v1/rpc/delete_access_events` | `401 / 42501 permission denied` |

Security advisor (`supabase db advisors --type security`): no
`rls_disabled_in_public`. INFO: `rls_enabled_no_policy` on legacy
`device_credentials` and `shared_keys` (intentional). WARN: SECURITY DEFINER
helpers executable by clients (§5.2), and leaked-password protection disabled.

### 6.2 Policy inventory

| Object | Policy | In repo? |
| --- | --- | --- |
| `profiles` | `profiles_owner_delete_other` — DELETE allowed to an active owner for any row except their own | ✅ `20261129010000_allow_owner_profile_delete.sql` |
| `profiles` | SELECT / INSERT / UPDATE policies | ❌ hosted only — **⚠ unverified text** |
| `app_records` | SELECT / INSERT / UPDATE / DELETE policies | ❌ hosted only — **⚠ unverified text** |
| `device_credentials`, `shared_keys` | RLS enabled, **no policies** (deny all clients) | hosted only |

The application's behaviour implies the following, which must be confirmed before
any RLS change:

- a signed-in user reads their own `profiles` row; an owner reads all;
- `app_records` rows are scoped by `owner_uid` (hence `writeRecord()` reads the
  existing `owner_uid` and preserves it rather than trusting the client);
- clients can insert/update/delete `app_records` rows in the collections the UI
  manages (this is how the browser writes credentials, tenants and invitations).

### 6.3 Verification and hardening SQL (run in the SQL editor, read-only first)

```sql
-- Current policy text (authoritative; the repo does not contain it)
select schemaname, tablename, policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public'
order by tablename, policyname;

-- Column-level write grants on profiles (is a self-update of `role` possible?)
select grantee, privilege_type, column_name
from information_schema.column_privileges
where table_schema = 'public'
  and table_name = 'profiles'
  and grantee in ('anon', 'authenticated')
order by grantee, privilege_type, column_name;

-- Retention + scheduler health
select jobid, jobname, schedule, command, active from cron.job;
select * from cron.job_run_details order by start_time desc limit 10;
```

Hardening to apply **after** confirming the current policies (each statement is
additive and reversible):

```sql
-- 1. A non-owner may never change their own role, status, tenant or scopes.
create or replace function public.profiles_self_update_guard()
returns trigger language plpgsql as $$
begin
  if auth.uid() = old.id and not exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'owner' and p.status = 'active'
  ) then
    if new.role is distinct from old.role
       or new.status is distinct from old.status
       or new.tenant_id is distinct from old.tenant_id
       or new.entrance_ids is distinct from old.entrance_ids
       or new.camera_ids is distinct from old.camera_ids
       or new.extra_permissions is distinct from old.extra_permissions then
      raise exception 'Only an owner may change role, status, scope or permissions';
    end if;
  end if;
  return new;
end $$;

create trigger profiles_self_update_guard
  before update on public.profiles
  for each row execute function public.profiles_self_update_guard();

-- 2. Access logs should be append-only for clients: the server writes every
--    real event (tenant-link, device-heartbeat) with the service role, which
--    bypasses RLS. Denying client INSERT stops forged "granted" rows.
--    Apply only after confirming the UI no longer writes accessEvents.
drop policy if exists app_records_insert on public.app_records; -- inspect first!
-- then recreate it with: and collection_name <> 'accessEvents'

-- 3. Trigger helpers must not be callable through the Data API.
revoke execute on function public.handle_new_user() from anon, authenticated;
revoke execute on function public.is_staff()            from anon, authenticated;
```

**Known client-side trust gap:** `unlockService.performRemoteUnlock()` inserts its
own `accessEvents` row from the browser. Until item 2 is applied, a signed-in user
can forge or delete their own access-log entries. The authoritative record is the
server-side one written by `tenant-link` / `device-heartbeat`.

---

## 7. Edge Functions

All four are deployed with `verify_jwt = false` (per `supabase/config.jsonc`) and
perform their own authorisation. Versions recorded at the last deploy:
`device-heartbeat` 24, `request-unlock` 6, `request-enrollment` 3, `tenant-link` 6.

| Function | Caller | Identity | Key gates | Limits / TTL | Writes |
| --- | --- | --- | --- | --- | --- |
| `request-unlock` | signed-in user | `auth.getUser()` on the Bearer token | profile active; role ∈ owner/parent/tenant or `device.remoteUnlock`; `remote_unlock_enabled` unless owner; tenancy window; entrance scope; device online (≤90 s heartbeat); `capabilities.remoteUnlock` | 5/min/user; 20 s TTL; relay 500–20000 ms | `unlockCommands` |
| `request-enrollment` | signed-in user | `auth.getUser()` | profile active; tenancy window; owner or `credentials.manage`; entrance scope; device online; enrollment capability | enroll 3/min, delete/clear 60/min; 120 s TTL | `enrollmentCommands` |
| `tenant-link` | anyone with the link | invitation token | invitation active, unused, in window, not `suspendedForAccess`, `permissionLevel = remote-unlock`; tenancy active + window; per-account Remote switch re-read live; ≥1 linked account active; entrance + controller online | 5/min per invitation; 20 s TTL | `unlockCommands` + `accessEvents` |
| `device-heartbeat` | ESP32 controller | `x-device-token` → SHA-256 vs `device_credentials.token_hash`, constant-time compare | device row exists for the token; per-device scoping of every read/write | returns pending commands; re-checks requester profile + tenancy at delivery | `devices`, `unlockCommands`, `enrollmentCommands`, `rfidCards`, `fingerprintRecords`, `accessEvents` |

Implementation notes that matter for maintenance:

- **Tenancy gate** is evaluated on the server clock at request time in
  `request-unlock`, `request-enrollment`, `tenant-link` (helper `activeTenant`) and
  again in `device-heartbeat` at command delivery. This is why an expired tenancy
  cannot unlock even with a cached page or a still-valid session.
- `request-unlock` decodes the JWT `sub` only to start the profile read early; the
  row is discarded unless `auth.getUser()` returns the same id.
- Ids are validated with `/^[a-zA-Z0-9_-]{3,80}$/` before touching the database.
- `request-enrollment` sanitises RFID UIDs to hex and clamps fingerprint template
  ids to 1–127.
- All functions return `Access-Control-Allow-Origin: *`. This is acceptable
  because they authenticate per request and never use cookies, but tightening it
  to the production origin (plus `localhost` for dev) is recommended.
- The relay duration is server-bounded but firmware-owned: the controller decides
  the final pulse (≈3 s, fail-safe defaults).

---

## 8. Security boundaries

| Boundary | Enforced by | Not sufficient alone |
| --- | --- | --- |
| Browser ↔ Postgres | RLS on `profiles` / `app_records` + publishable key | UI role checks, hidden routes |
| Browser ↔ hardware | Edge Functions (session, role, scope, tenancy, liveness) + device token | client-side permission matrix |
| Controller ↔ cloud | SHA-256 device token, constant-time compare, per-device scoping | network location |
| Link visitor ↔ hardware | invitation token + full re-validation per action | token secrecy alone |
| Service role | only inside Edge Functions (`SUPABASE_SECRET_KEYS`) | never in a `VITE_*` variable |
| PWA cache | static assets only; `/api/*`, non-GET and cross-origin bypass | — |

Rules for maintainers:

1. **Never** put a service-role/secret key in `.env.local` or any `VITE_*`
   variable — Vite inlines those into the public bundle.
2. Every new backend action must re-derive role, scope and tenancy from the
   database; never trust ids, roles or flags sent by the browser.
3. The UI permission matrix (`src/lib/permissions.ts`) is a UX aid. The Edge
   Functions are the authority.
4. A physical credential is deleted on the controller first; the website record is
   removed only after the controller confirms.
5. Fingerprint templates never leave the R307S; only slot metadata is stored.

---

## 9. Environment variables

### 9.1 Client (build time, public — inlined into `dist/`)

| Variable | Required | Purpose |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | ✅ live | `https://bdzkiufnstmtqpbiahiv.supabase.co` |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | ✅ live | publishable/anon key — public by design |
| `VITE_DEMO_MODE` | — | `true` forces demo mode even with Supabase configured |
| `VITE_APP_ORIGIN` | recommended | canonical origin used in share links; falls back to `window.location.origin` |
| `VITE_STREAM_GATEWAY_URL` | — | public go2rtc/MediaMTX base for camera status |
| `VITE_INTERCOM_ENABLED` | — | `true` reveals the intercom UI |
| `VITE_FIREBASE_*` (7) | legacy | read by `firebaseClient.ts` / `env.ts`; only used by the disabled device path |
| `VITE_API_BASE_URL` | legacy | Firebase Functions base URL; used only when `repo.mode === 'firebase'`, which the app never enters |

If both Supabase values are missing, the app starts in demo mode
(`isDemoMode = demoModeForced || !hasSupabaseConfig()`). The service worker and
install prompt require HTTPS in production.

### 9.2 Edge Functions (server-side, injected by Supabase — do not hard-code)

| Variable | Used by | Notes |
| --- | --- | --- |
| `SUPABASE_URL` | all four | injected automatically |
| `SUPABASE_PUBLISHABLE_KEYS` | request-unlock, request-enrollment | JSON `{ "default": "..." }`; falls back to `SUPABASE_ANON_KEY` |
| `SUPABASE_SECRET_KEYS` | all four | JSON `{ "default": "..." }`; falls back to `SUPABASE_SERVICE_ROLE_KEY`. **Never expose** |

### 9.3 Hosted configuration (Supabase dashboard, not in the repo)

- **Auth → URL Configuration:** Site URL = the production origin (e.g.
  `https://your-domain`), plus exact redirect URLs for the same origin.
  `supabase/config.jsonc` only configures *local* dev (`http://127.0.0.1:3000`).
- **Auth → Providers:** Email enabled; leaked-password protection currently
  disabled (see §11).
- **Database → Extensions:** `pg_cron` (created by migration).

### 9.4 Local-only secrets (never committed)

| File | Purpose |
| --- | --- |
| `.env.local` | local `VITE_*` values (gitignored) |
| `.device-token.txt` | the live controller token (gitignored) |
| `.device-token-hash.txt` | its SHA-256, matching `device_credentials.token_hash` |

Both token files are the only copy of the live controller credential in this
workspace — do not delete or print them; rotate through the controller if they
leak.

---

## 10. Build, test and deploy runbook

### 10.1 Local development

```bash
npm install                 # package-lock.json is the active lockfile
npm run dev                 # http://127.0.0.1:5173 (also binds the LAN for phone testing)
npm run typecheck           # tsc --noEmit
npm run test                # vitest run — 44 tests
npm run build               # typecheck + vite build -> dist/
```

Demo mode needs no environment at all. For live data, copy `.env.example` to
`.env.local` and fill `VITE_SUPABASE_URL` + `VITE_SUPABASE_PUBLISHABLE_KEY`.

### 10.2 Database migrations

```bash
npx supabase link --project-ref bdzkiufnstmtqpbiahiv
npx supabase db push                  # applies supabase/migrations/*.sql
npx supabase db advisors --remote --type security --level info
```

Migrations are idempotent (`do $$ ... $$` guards, `create or replace`,
`drop ... if exists`) so they can be re-run safely. Policy changes made in the
dashboard are **not** captured — export them into a migration after any change.

### 10.3 Edge Functions

```bash
npx supabase functions deploy device-heartbeat request-unlock request-enrollment tenant-link \
  --use-api --no-verify-jwt --yes
npx supabase functions list          # confirm the version numbers increased
```

`--no-verify-jwt` is required: the gateway JWT check is replaced by explicit
`auth.getUser()` / token validation inside each function. Keep the flag and the
in-function checks together — never enable the gateway check *and* assume the
functions still work for `tenant-link` / `device-heartbeat` (they authenticate
with a token, not a Supabase session).

### 10.4 Frontend hosting and PWA assets

```bash
npm run build
# upload dist/ to any static host with:
#   - SPA fallback: all unknown paths -> /index.html
#   - /sw.js and /manifest.webmanifest: Cache-Control: no-cache
#   - hashed assets under /assets: public, max-age=31536000, immutable
#   - security headers: nosniff, Referrer-Policy, X-Frame-Options, Permissions-Policy
```

**No secret is needed to build** — only the two public Supabase values.
`dist/` receives `public/*` verbatim (unhashed), so the icon files keep stable
names. Because of that, **any change to the icon artwork requires bumping
`CACHE` in `public/sw.js`** (currently `mahfooz-homes-v14`); otherwise installed
clients keep serving the old precached icon.

`firebase.json` still encodes headers and the legacy `/api/*` rewrites; a
non-Firebase host needs the same headers and the SPA fallback.

### 10.5 First-run checklist for a new environment

1. `npm install && npm run build` passes.
2. `supabase db push` applied; `pg_cron` job `smart-access-retention` exists.
3. Four functions deployed and `ACTIVE`.
4. Auth Site URL + redirect URLs point at the real origin.
5. Owner account exists with an active `profiles` row (`role = owner`).
6. Device row exists for the controller and `device_credentials.token_hash`
   matches the token flashed into the firmware.
7. Sign in as owner, confirm data loads, then **sign in as a tenant** and confirm
   they see only their own events and tenancy.
8. Trigger a remote unlock with the controller online and confirm the UI only
   reports success after the acknowledgement.

---

## 11. Known risks and maintenance backlog

Ordered by impact. None of these breaks the current app; each is a hardening step.

1. **RLS policy text is not versioned.** Only `profiles_owner_delete_other` lives
   in the repo. Run §6.3 query 1 and commit the result as a baseline migration.
2. **`profiles` self-update may allow role escalation.** `AppProvider` updates the
   caller's own row (used for `remoteUnlockEnabled`). If the UPDATE policy is not
   column-restricted, a user could raise their own `role`. Apply the guard trigger
   in §6.3 after inspection.
3. **SECURITY DEFINER helpers callable by clients** (`handle_new_user`,
   `cascade_deleted_profile`, `is_staff`) — revoke `EXECUTE` from `anon` /
   `authenticated`.
4. **Client-written access logs.** The browser inserts `accessEvents` for its own
   unlock. Server-side rows from `tenant-link` / `device-heartbeat` are
   authoritative; consider denying client INSERT entirely.
5. **Weak invite tokens.** `src/pages/Invitations.tsx` generates the token with
   `Math.random()`. Replace with `crypto.getRandomValues` (32 bytes, base64url).
6. **`uses` is never incremented.** `tenant-link` enforces `uses < maxUses` but
   nothing increments `uses`, so a multi-use link is effectively unlimited within
   its window. Increment it server-side on the first successful unlock, or set
   `maxUses = 1` everywhere.
7. **Leaked-password protection disabled** in Supabase Auth — enable it.
8. **CORS `*`** on all four functions — restrict to the production origin.
9. **No CSP** in the hosting headers — add one (the app loads Google Fonts, so
   `style-src`/`font-src` must allow `fonts.googleapis.com` / `fonts.gstatic.com`).
10. **Legacy Firebase source is still in the tree** — `functions/src`,
    `firestore.rules`, `firestore.indexes.json`, `database.rules.json`,
    `firebase.json` rewrites, `src/services/deviceApi.ts`,
    `src/lib/firebaseClient.ts` and the `firebase` npm dependency are not used by
    the runtime (the `repo.mode === 'firebase'` branch is unreachable). Removing
    them is a code change across `env.ts`, `repository.ts`, `unlockService.ts`,
    `Settings.tsx` and `InviteAccept.tsx`, so it was deliberately **not** done in
    this cleanup; schedule it as a separate change once no Firebase-hosted
    deployment is needed.
11. **Two lockfiles** (`bun.lock` + `package-lock.json`). npm is the active
    toolchain; keep one.
12. **`npm run dev` / `preview` bind `0.0.0.0`.** Convenient for phone testing on
    the LAN, but on a shared network it exposes the dev server. Use
    `--host 127.0.0.1` when that is not wanted.
13. **`supabase/config.jsonc` uses port 3000 for `site_url`** while Vite serves
    5173. Local magic-link flows will not redirect correctly without aligning
    them.
14. **Residual old-name strings (non-visible).** `package.json` name/description,
    the demo account domain (`@smartaccess.pro` in `src/data/demoSeed.ts`), code
    comments and the legacy Firebase rules/docs still say "Smart Access Pro".
    None of these is a rendered brand label, and changing the demo domain would
    alter seeded data, so they were left as-is.
15. **Untested at runtime:** multi-tenant isolation with real accounts (no test
    credentials were available). This is the one check worth repeating with two
    real accounts after any RLS change.

---

## 12. Cleanup changelog

### 12.1 2026-12-01 · revision 2 (this cleanup)

Deleted, each verified to be unreferenced by the build, the runtime or any script:

| Path | Why it was safe to delete |
| --- | --- |
| `functions/node_modules/` (~85 MB) | dependencies of the legacy Firebase Cloud Functions only; not part of the Vite build. `npm install` inside `functions/` restores them if that path is ever revived |
| `functions/lib/` | compiled JavaScript + source maps of `functions/src` (a gitignored TS build artifact) |
| `.firebase/hosting.ZGlzdA.cache` | Firebase CLI deploy cache; regenerated by the CLI |
| `.freebuff/*.log` (23 build/test/deploy logs) | one-off run logs from earlier sessions |
| `.freebuff/heartbeat-probe*.json`, `.freebuff/edge-check/*.js` | scratch Edge Function probes and bundles |
| `.freebuff/patch_firmware.py`, `.freebuff/schema_probe.sql` | one-off scratch scripts, referenced by nothing |

Deliberately **kept**: `.freebuff/project-id` + `.freebuff/.gitignore` (Desktop
project marker), `.cloud-attachments/*.webp` (source artwork for the logo),
`.device-token*.txt` (the only copy of the controller credential),
`supabase/.temp/` (CLI link state), `dist/` (build output, regenerated by
`npm run build`), and both lockfiles.

No source file, asset, migration, policy or Edge Function was modified in this
cleanup — only the report below and the deletions above.

### 12.2 2026-12-01 · revision 1 (earlier cleanup + rebrand)

| Path | Why it was safe to delete |
| --- | --- |
| `src/pages/Cameras.tsx.20261127_010459.bak`, `Dashboard.tsx.…bak` | stale copies; not imported (only `.tsx` files are compiled) |
| `src/pages/RemoteAccess.tsx.backup-one-tap-…` | superseded snapshot |
| `src/services/unlockService.ts.backup`, `.backup-20261126-233812` | superseded snapshots |
| `functions/src/seed.ts.backup` | superseded snapshot |
| `supabase/functions/{device-heartbeat,request-unlock}/*.backup*` | superseded snapshots |
| `.backups/` (8 files) | project-level backup folder, superseded |
| `supabase-migration-backup-20261126151906/` (5 files) | older copies of live `src/` files; contained no migrations despite the name |
| `tmp/` (`exitmod.mjs`, `patch-firmware-gpio3.py`, `harness/*`) | one-off scratch scripts |
| `src/services/firestoreRepository.ts` | Firestore repository, not imported anywhere |
| `src/components/MethodBadge.tsx` | not imported by any page or component |
| `public/icon.svg`, `public/icon-maskable.svg` | replaced by the PNG icon set |
| `.freebuff/fw-build/` (~155 MB), `.freebuff/fw-build-sync/` (~80 MB) | regenerable ESP32/PlatformIO build caches |

Rebrand work in the same revision (visible strings and PWA metadata only):

- `index.html` — title "Mahfooz Homes — Secure Your Entrance. Connect Your Home.",
  `apple-mobile-web-app-title`, PNG favicon + apple-touch-icon.
- `public/manifest.webmanifest` — `name` / `short_name` = "Mahfooz Homes", PNG
  icon entries; shortcuts unchanged.
- `public/sw.js` — brand comment; `CACHE` bumped to `mahfooz-homes-v14`;
  `PRECACHE` lists the PNG icons.
- `public/offline.html` — title and body text.
- `src/components/Icon.tsx` — `BrandMark` renders `<img src="/logo.png">` with
  `object-contain`; `Logo` delegates to it.
- `src/App.tsx`, `src/components/layout/AppShell.tsx`, `src/pages/Login.tsx`,
  `src/pages/Settings.tsx`, `src/pages/Invitations.tsx`,
  `src/pages/InviteAccept.tsx`, `src/pages/TenantLinkAccess.tsx` — visible brand
  strings only.
- New PNG assets derived from the uploaded artwork: `public/logo.png`,
  `public/icon-192.png`, `public/icon-512.png`,
  `public/icon-maskable-512.png`. The interior checkerboard baked into the source
  image was replaced with true alpha (69 % of the 512 icon fully transparent),
  the badge ring, shield, lock, emblem and cyan/metallic shading preserved, and the
  maskable variant flattened to solid `#0b1526` inside the 400 px safe zone.

---

## 13. Quick reference

| Task | Command / location |
| --- | --- |
| Run the app | `npm run dev` |
| Typecheck | `npm run typecheck` |
| Tests | `npm run test` |
| Build | `npm run build` |
| Apply migrations | `npx supabase db push` |
| Deploy functions | `npx supabase functions deploy … --no-verify-jwt` |
| Function logs | `npx supabase functions logs <name>` |
| Retention job | `select * from cron.job where jobname = 'smart-access-retention';` |
| Retention runs | `select * from cron.job_run_details order by start_time desc limit 10;` |
| Inspect policies | §6.3, query 1 |
| Brand mark | `src/components/Icon.tsx` → `/logo.png` |
| PWA cache key | `public/sw.js` → `CACHE` (bump on any icon change) |
| Rotate device token | generate 64 hex chars → SHA-256 → update `device_credentials.token_hash` → flash controller → restart heartbeat |
