# Alexa / Sinric Pro coordination

The current ESP32 firmware already exposes the lock through **Sinric Pro**. That
integration is independent of SMART ACCESS PRO and is **not** wired into this
backend yet. Nothing in this app should be read as "Alexa now works with the
PWA".

## 1. Current state (honest)

| Capability | Status |
| --- | --- |
| Alexa voice control of the relay via Sinric Pro | Exists in firmware, unchanged |
| Sinric Pro state visible in the PWA | **Not implemented** |
| PWA unlock triggering Sinric Pro / Alexa | **Not implemented** |
| Shared command serialisation between Alexa and PWA | **Required before enabling both** |

## 2. The conflict to avoid

Two independent unlock paths (Alexa → Sinric Pro, PWA → HTTPS command queue) can
interleave:

- Alexa is asked to unlock while a remote command is in flight.
- Alexa "locks" while the firmware is mid-release, truncating or extending it.
- The two paths report different states to different systems.

The relay must never be held on indefinitely, and a "lock" request must not
cancel the firmware's own re-lock timer in a way that leaves the door open.

## 3. Recommended architecture

Keep **one actuator owner**: the firmware.

```
Alexa ──► Sinric Pro ──┐
                       ├──► firmware requestUnlock(source) ──► relay + timer
PWA ──► Cloud Functions┘
```

1. **Single unlock function in firmware.**
   `requestUnlock(source)` rejects a new request while a release is in progress
   (or extends only by a fixed, bounded amount). It always arms the re-lock timer.
2. **State machine.**
   `LOCKED → RELEASING(≤ maxDuration) → LOCKED`. No source may set a permanent
   `UNLOCKED` state. A `lock` request during `RELEASING` may shorten the timer to
   zero but must not leave it open.
3. **Report the actor.**
   Firmware includes `lastActor` (`rfid`, `fingerprint`, `remote`, `alexa`,
   `emergency`) and `lastReleaseMs` in the heartbeat. The PWA can display "Last
   release: Alexa" without pretending it controls Alexa.
4. **Rate limit both paths.**
   Firmware enforces a minimum interval (e.g. 3 s) between activations and a
   maximum number of activations per minute, regardless of source.
5. **Do not expose device secrets to Sinric Pro.**
   Sinric Pro should continue to control the device through its own device ID and
   key stored in firmware. Never reuse the SMART ACCESS PRO device token in the
   Sinric Pro dashboard.
6. **Optional consolidation (future).**
   If unified audit is required, disable the direct Sinric Pro relay capability
   and expose the lock as a read-only/status-only Alexa device. Commands then go:
   Alexa → (your skill or Sinric Pro webhook) → Cloud Function → command queue →
   firmware. That gives one audit trail, rate limiting, expiry and
   acknowledgement.

## 4. Migration steps (when ready)

1. Verify the current firmware's Sinric Pro handler and confirm it calls the same
   `requestUnlock()` gate as RFID/fingerprint.
2. Add `lastActor` / `lastReleaseMs` telemetry to the heartbeat payload.
3. Keep Sinric Pro credentials in firmware/NVS and out of the PWA and Firebase.
4. Add a Cloud Function webhook if Alexa should create `unlockCommands`; reuse the
   same expiry, replay and acknowledgement logic — never a direct relay call.
5. Test interleaving: Alexa unlock while a PWA command is pending; PWA unlock
   while Alexa holds the release; repeated voice commands; network loss mid-cycle.
6. Confirm emergency release and fire-safety behaviour are unaffected by either
   path.

Until step 2 ships, the PWA explicitly does not display Sinric Pro or Alexa state.
