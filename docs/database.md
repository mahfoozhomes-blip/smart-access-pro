# Firestore data architecture (LEGACY)

> **Legacy document.** The live application no longer reads or writes Firestore.
> Its data lives in Supabase: `public.profiles` plus the `public.app_records`
> JSON envelope. See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the current model.
> This file is kept only to explain the Firebase-era collections and rules that
> still exist in `firestore.rules` / `functions/`.

## Collections

| Collection | Purpose | Client access |
| --- | --- | --- |
| `users` | Profile, role, entrance/camera scope, tenant switch | Read own (owner reads all). Owner writes. Self may update `remoteUnlockEnabled` only. |
| `floors` | Floor metadata | Read: active users. Write: owner. |
| `entrances` | Entrance ↔ floor ↔ controller placement | Read: active. Write: owner. |
| `devices` | Controller record and last telemetry | Read: user with entrance access. Write: owner. |
| `deviceSecrets` | SHA-256 device token hash | **Denied to all clients** |
| `tenants` | Tenancy, validity, permissions | Read: owner, or the tenant's own record. Write: owner. |
| `rfidCards` | Card metadata | Credential managers only |
| `fingerprintRecords` | Sensor slot metadata (never templates) | Credential managers only |
| `accessEvents` | Authorisation events | Scoped read. **Server writes only.** |
| `unlockCommands` | Expiring command queue | Read own (owner all). **Server writes only.** |
| `enrollmentRequests` | Enrollment workflow | Read: credential managers. Server writes. |
| `cameras` | Camera metadata + public viewer URL | Read: entrance scope. Write: owner. |
| `cameraSecrets` | RTSP/NVR credentials | **Denied to all clients** |
| `invitations` | Expiring invite tokens | Invitation managers |
| `notifications` | Per-user notifications | Read own. Server writes. |
| `systemSettings` | Building settings | Read: active. Write: owner. |
| `auditLogs` | Administrative audit trail | Read: owner. Server writes. |

## Key documents

```jsonc
// devices/{deviceId}
{
  "deviceId": "esp32-main",
  "deviceName": "Main Entrance Controller",
  "model": "ESP32-S3 N16R8",
  "entranceId": "ent-main",
  "floorId": "floor-ground",
  "status": "online",                 // online | offline | unknown
  "firmwareVersion": "2.4.1",
  "lastSeen": "2026-01-01T10:00:00.000Z",
  "lastReportedLockState": "locked",  // controller report, not a door sensor
  "lockStateReportedAt": "2026-01-01T10:00:00.000Z",
  "hasDoorSensor": false,
  "unlockDurationMs": 3000,
  "capabilities": { "rfid": true, "fingerprint": true, "remoteUnlock": true, "…": true }
}
```

```jsonc
// unlockCommands/{commandId}
{
  "commandId": "cmd_7FQ2XK91PLM4AB2C",
  "deviceId": "esp32-main",
  "entranceId": "ent-main",
  "requestedBy": "uid",
  "requestedByName": "Samir Haddad",
  "commandType": "remote-unlock",
  "requestedAt": "2026-01-01T10:00:00.000Z",
  "expiresAt": "2026-01-01T10:00:20.000Z",
  "status": "pending",                // pending | acknowledged | failed | expired
  "acknowledgedAt": null,
  "result": null,                     // success | device-error | timeout | rejected
  "errorCode": null,
  "deliveredAt": null
}
```

```jsonc
// accessEvents/{eventId}
{
  "eventId": "evt_…",
  "deviceId": "esp32-main",
  "entranceId": "ent-main",
  "userId": "uid",
  "userName": "Karim Haddad",
  "credentialType": "rfid",           // rfid | fingerprint | remote | admin | unknown | system
  "credentialReference": "UID-1001",
  "eventType": "access",              // access | unlock-command | enrollment | device | admin | invitation
  "result": "granted",                // granted | denied | info
  "timestamp": "2026-01-01T09:48:00.000Z",
  "source": "device",                 // device | remote | admin | system
  "controllerId": "esp32-main",
  "isDemo": false
}
```

```jsonc
// tenants/{tenantId}
{
  "tenantId": "ten-1",
  "fullName": "Nadia Salem",
  "email": "tenant@example.com",
  "phone": "+1 555 0123",
  "floorId": "floor-2",
  "floorName": "Floor 2",
  "entranceId": "ent-main",
  "status": "active",
  "validFrom": "…",
  "validUntil": "…",
  "permissions": { "remoteUnlock": true, "cameraIds": ["cam-main-gate"] }
}
```

## Indexes

Composite indexes live in `firestore.indexes.json`:

- `unlockCommands`: `requestedBy + requestedAt` (rate limiting), `deviceId + status + expiresAt` (polling), `status + expiresAt` (watchdog).
- `enrollmentRequests`: `deviceId + status + createdAt`.
- `devices`: `status + lastSeen` (offline sweep).
- `invitations`: `tokenHash` (redemption lookup).

## Scoped list reads

Security rules are filters, not SQL. The retired Firestore adapter (removed in
the 2026-12-01 cleanup) therefore issued role-scoped queries:

- owner: unscoped lists for data they administer.
- parent: `entranceId in [assigned entrances]` for devices, cameras and events.
- tenant/guest: `userId == uid` for events, `tenantId == …` for their tenancy.
- credential/invitation managers: full lists only with the matching permission.

## Data lifecycle

1. Controller heartbeat updates `devices`, not events.
2. Local access events are buffered on the device and uploaded; the backend
   creates `accessEvents`.
3. Remote unlock: function creates `unlockCommands` → device poll/ack → function
   updates the command and writes an `accessEvent`.
4. Watchdogs (every 5 min) expire stale commands and mark silent devices offline.
5. Demo data lives only in `localStorage` under `smart-access-pro.demo.db.v1` and
   is never written to Firestore.

## Never stored

- Fingerprint templates (remain in the R307S).
- Raw device tokens (hashed only).
- Plaintext camera/RTSP credentials in client-readable documents.
- Any password or Firebase admin credential in the frontend.
