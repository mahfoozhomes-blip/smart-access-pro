# ESP32-S3 device communication protocol

Version 1 — HTTPS request/response with a polled command queue.
Applies to the **ESP32-S3 N16R8** controller with RC522 RFID, R307S fingerprint
sensor, fail-safe 12 V electromagnetic lock, SSD1306 OLED, joystick, buzzer and
onboard RGB LED.

> Nothing in this document changes the existing GPIO mapping, relay polarity
> (active-LOW) or lock safety logic. Firmware must be inspected before any pin or
> polarity change.

---

## 1. Roles and trust boundaries

| Party | Trust |
| --- | --- |
| PWA (browser) | Authenticated **user**. Never sees device credentials. |
| Cloud Functions | Authoritative. Verifies user role, entrance scope, tenancy validity, rate limits, command expiry. |
| ESP32 firmware | Holds the device token. Executes only validated, unexpired commands. |
| Firestore | `deviceSecrets/{id}` stores a SHA-256 hash only. No client may read it. |

Device credentials:

- `X-Device-Id: esp32-main`
- `X-Device-Token: <64 hex chars>` — generated once by `/apiBootstrap`, printed
  once, stored in device NVS, never retrievable again.
- All traffic over HTTPS with certificate validation. Plain HTTP is refused by
  the functions (Firebase Hosting terminates TLS).

Time is part of the security model: the controller must sync via SNTP before
processing commands, because command validity is expressed as absolute
`expiresAt` timestamps.

---

## 2. Endpoints

Base URL: `https://us-central1-<project>.cloudfunctions.net`
(or `https://<hosting-domain>/api/device/...` for the rewritten routes).

### 2.1 Heartbeat — every 30 s

```
POST /apiDeviceHeartbeat
X-Device-Id: esp32-main
X-Device-Token: <token>
Content-Type: application/json

{
  "firmwareVersion": "2.4.1",
  "lockState": "locked",          // locked | unlocked | unknown
  "ipAddress": "192.168.1.42"
}
```

Response:

```json
{
  "serverTime": "2026-01-01T10:00:00.000Z",
  "heartbeatIntervalMs": 30000,
  "commandPollIntervalMs": 250,
  "unlockDurationMs": 3000,
  "maxUnlockDurationMs": 20000,
  "command": null
}
```

**Latency contract.** On the Supabase backend the heartbeat response is also
the command channel: when a pending remote-unlock command exists, `command`
carries it and the same beat claims it so no other controller can take it.
Firmware must therefore repeat the beat every `commandPollIntervalMs` (250 ms)
while the door is idle, and must not wait for the 30 s telemetry interval before
the next poll. Actuate the relay as soon as `command` is parsed, and send the
acknowledgement in the very next beat (or immediately, if the firmware acks
out of band). Waiting for the following telemetry beat to ack adds a full poll
interval to the time the app shows the door as unlocked.

`commandPollIntervalMs` is the server's advertised floor on tap-to-relay
latency. Do not lengthen it locally; the backend runs the command query in
parallel with the rest of the beat so a short interval stays cheap.

`unlockDurationMs` is the release time configured in Access Control → Edit
Controller. Every heartbeat echoes it, so firmware can apply a changed value
without waiting for the next remote-unlock command. It is always between 500 and
20 000 ms (default 3000) and is the value the backend also stamps into the next
remote-unlock command. The web form offers presets up to 20 000 ms (15 s and
20 s included), so firmware must accept the full range.

The same value must govern **every** unlock source: RFID, fingerprint, the GPIO
3 exit button input (when the firmware applies a timed release), and remote
commands. Firmware should store the heartbeat value and have its single relay
function use it on each release, so changing the duration applies to all methods
at once. Remote commands carry the controller's current value at delivery time,
so a change also governs requests that were already queued.

Rules:

- A heartbeat is **telemetry**, not proof that a door is open or closed.
- `lockState` is the controller's own view. It may only be reported as
  `unlocked` while the relay is actually released.
- The backend marks a device offline after 3 minutes without a heartbeat (every
  5 minutes). The UI then disables remote unlock and enrollment.
- The heartbeat may also carry the decisions the controller made since the last
  beat in `accessEvents`. Each item has `eventId`, `credentialType` (`rfid`,
  `fingerprint` or `exit`), `credentialReference`, `result` and `timestamp`.
- **GPIO 3 push exit button:** report `credentialType: "exit"` (no credential
  reference is needed). The backend logs it as **Push Exit Button**, attributes
  it to the exit switch rather than a person, and derives a stable event ID from
  the device and timestamp when `eventId` is omitted. An exit press opens the
  door locally by design and must never depend on the network.
- Firmware that cannot batch an exit entry may instead send a top-level
  `exit: true` (also accepted: `exitButton`, `exitSwitch`, `pushExit`,
  `exitEvent`, `exitTrigger`, `rex`, `egress`, or `trigger: "exit"` / `"gpio-3"`).
  Include `exitTimestamp` and `exitEventId` when available; without them the
  backend records the press once and uses a 15-second bucket so repeated
  heartbeats cannot duplicate the log entry. `accessEvents` may also be sent as
  `events`, `accessLog`, `access_log` or `logs`, and batch entries may name the
  trigger in `credentialType`, `trigger`, `type`, `kind`, `event` or `method`.
- The controller **must read GPIO 3 and report the press**; the backend cannot
  log a button it is never told about. A minimal input handler belongs in
  `loop()` next to the joystick scan, and the heartbeat payload only needs
  `"exit": true` for the beat in which the switch went LOW. The relay must
  still release locally without waiting for the network.

### 2.2 Poll commands — every 1 s while idle (Supabase: via the heartbeat)

On the Supabase deployment the heartbeat response is the command poll (see
2.1); there is no separate commands endpoint to call. The route below is the
legacy Firebase host and returns the same command shape.

```
GET /apiDeviceCommands
X-Device-Id / X-Device-Token
```

```json
{
  "commands": [
    {
      "commandId": "cmd_7FQ2XK91PLM4AB2C",
      "commandType": "remote-unlock",
      "requestedAt": "2026-01-01T10:00:00.000Z",
      "expiresAt": "2026-01-01T10:00:20.000Z",
      "unlockDurationMs": 15000
    }
  ],
  "serverTime": "2026-01-01T10:00:02.000Z"
}
```

`unlockDurationMs` is the timed release the firmware must honour (for example
5000 keeps the relay released for about five seconds). Values are milliseconds
between 500 and 20 000; never hold the relay longer than 20 s. If the field is
missing, fall back to the heartbeat's value, then to 3000 ms.

The hold must be measured from the moment the relay is energised, with a
non-blocking `millis()` deadline that is serviced by the main loop. Blocking the
loop with `delay()` during the release makes local RFID, fingerprint and exit
handling re-lock early and drift short of the configured time; the relay must
stay released for the full value before it re-energises.

### 2.3 Acknowledge — exactly once per command

```
POST /apiDeviceAck
{ "commandId": "cmd_...", "result": "success", "relayMs": 3000 }
```

Failure form:

```json
{ "commandId": "cmd_...", "result": "failed", "errorCode": "relay-fault" }
```

Responses:

- `200 { "ok": true, "status": "acknowledged" }`
- `409` when the command is expired, was already acknowledged, or belongs to
  another device. The relay must not be activated in these cases.

### 2.4 Enrollment

The admin-facing call is `POST /apiDeviceEnrollment` (user auth, returns after
the controller reports). The controller only sees the device-side endpoints:

```
GET  /apiDeviceEnrollmentPoll     -> { "request": { "requestId": "enr_...", "kind": "fingerprint" | "rfid", "label": "FP-005", "expiresAt": "..." } }
                                    or { "request": null }
```

```
POST /apiDeviceEnrollmentResult
{ "requestId": "enr_...", "status": "completed", "sensorTemplateId": 5 }
{ "requestId": "enr_...", "status": "completed", "uid": "04:A2:1B:9C" }        // RFID read
{ "requestId": "enr_...", "status": "failed", "message": "no finger detected" }
```

**Biometric rule:** the R307S stores the template. Firmware returns only the
sensor slot ID. Templates are never serialised, transmitted or stored in
Firebase.

---

## 3. Command lifecycle and safety contract

```
user request
   ↓ backend: role + entrance + tenancy + capability + online + rate limit
pending command (TTL 20 s, unique ID, single use)
   ↓ device polls (deliveredAt recorded)
firmware validates: device binding, not expired, unseen command ID
   ↓
relay released for firmware-defined duration (≈3 s), then re-energised (fail-safe)
   ↓
acknowledgement (success | failed)
   ↓ backend transaction: pending → acknowledged | failed | expired
access event written; PWA shows the confirmed result
```

Mandatory firmware behaviour:

1. **Never activate the relay for an expired command.** Compare `expiresAt`
   against an SNTP-synced clock before touching the relay.
2. **Replay protection.** Keep the last 32 processed `commandId` values in NVS
   (or RTC memory) and ignore any repeat.
3. **Single actuator path.** All unlock sources (local RFID, fingerprint, remote
   command, emergency release) go through one function that owns the relay and
   re-locks after the configured duration.
4. **Fail-safe on error.** A watchdog reset, brown-out, TLS failure or malformed
   payload must leave the lock energised (locked), never released.
5. **Emergency exit and fire safety stay independent** of network and firmware
   command handling.
6. **Local authentication is offline-first.** RFID/fingerprint verification must
   not require the backend. If the network is down, local access continues and
   events queue in NVS for later upload.
7. **Acknowledged ≠ door open.** Only a door-position sensor may report physical
   state. This build has none, so the UI labels the value "last reported".

Statuses recorded by the backend:

| Status | Meaning | Relay activated? |
| --- | --- | --- |
| `pending` | queued, not yet acknowledged | not yet |
| `acknowledged` | controller reported success | yes, for its timed release |
| `failed` | controller reported an error | no / aborted |
| `expired` | never acknowledged within 20 s | **no** |

---

## 4. Firmware loop sketch (Arduino-style, no pin changes)

```cpp
void loop() {
  keepLocalAccessWorking();          // RC522 + R307S + OLED menus (unchanged)
  ensureTimeSynced();                // SNTP; commands are invalid without a clock
  serviceSinricPro();                // existing Alexa path (see alexa-sinricpro.md)

  if (millis() - lastHeartbeat > 30000) {
    postHeartbeat(currentLockState());
    lastHeartbeat = millis();
  }

  if (millis() - lastPoll >= commandPollIntervalMs) {   // 250 ms from the beat
    Command command;
    if (fetchPendingCommand(command)) {
      if (command.expiresAt > nowEpochMs() && !wasProcessed(command.commandId)) {
        markProcessed(command.commandId);
        bool ok = requestUnlock(SOURCE_REMOTE, command.commandId);   // timed release
        sendAck(command.commandId, ok);
      } else {
        sendAckFailure(command.commandId, "expired-or-duplicate");
      }
    }
    lastPoll = millis();
  }

  servicePendingEnrollment();
  serviceLockTimer();                // re-energise relay after release window
}
```

`requestUnlock()` is the single gate used by every source: it refuses to run
while an unlock is already in progress, applies the configured duration and
updates the OLED/buzzer feedback.

---

## 5. Failure handling matrix

| Situation | Device action |
| --- | --- |
| TLS/Wi-Fi down | Keep local access. Buffer events in NVS. Retry with backoff. |
| Poll returns nothing | Nothing. Do not report a state change. |
| Command expired | Ack `failed` with `errorCode: expired`; do not actuate. |
| Duplicate command ID | Ack `failed` with `duplicate`; do not actuate. |
| Relay/strike fault | Ack `failed` with `relay-fault`; log; keep lock energised. |
| NVS full | Drop oldest queued events, never drop pending commands. |
| Power loss during release | Fail-safe: lock re-energises on boot. |

---

## 6. Optional MQTT over TLS (future)

The payload contracts above are transport-independent. Later, the controller may
subscribe to `devices/{deviceId}/commands` and publish to
`devices/{deviceId}/ack`, `.../heartbeat`, `.../enrollment` with the same JSON.
The frontend does not change: Cloud Functions remain the only command author, and
the same expiry, replay and acknowledgement rules apply. Until then, HTTPS
polling is the supported path.

---

## 7. Required inputs to go live

- Device token provisioned once via `/apiBootstrap` (or a rotation function).
- Firmware flashed with: device ID, token, API base URL, SNTP servers, unlock
  duration, relay polarity unchanged.
- `VITE_API_BASE_URL` set for the PWA and `APP_ORIGIN` set for the functions.
- A Firestore composite index deployment (`firestore.indexes.json`).
- Verified clock (within a few seconds) on the controller.
