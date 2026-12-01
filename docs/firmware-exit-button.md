# GPIO 3 push exit button — firmware change

The backend, database and Access Logs page already accept and render exit
presses. A press only reaches them if the controller reports it.

## Why no log appears today

The sketch built into `.freebuff/fw-build` (`0.3.0-enrollment`) never reads
GPIO 3 and its heartbeat payload contains only `deviceId`, `firmwareVersion`,
`lockState` and `ipAddress`. Nothing in that firmware ever sends a credential or
exit event, so no server-side change can create a log row for the switch.

## Required change

Add the input next to the other wiring constants:

```cpp
#define EXIT_BTN 3
bool exitPending = false;
```

Initialise it with the other pins in `setup()`:

```cpp
pinMode(EXIT_BTN, INPUT_PULLUP);
```

Scan it in `loop()` next to the joystick scan. The relay release must stay
local and immediate — never wait for Wi-Fi:

```cpp
static bool exitHeld = false;
const bool exitDown = digitalRead(EXIT_BTN) == LOW;
if (exitDown && !exitHeld) {
  exitHeld = true;
  exitPending = true;              // report exactly this press once
  triggerLocalExitUnlock();        // your existing local relay release
} else if (!exitDown) {
  exitHeld = false;
}
```

Add the flag to the heartbeat body in `sendSupabaseHeartbeat()`, after the
`ipAddress` field:

```cpp
if (exitPending) payload += ",\"exit\":true";
```

Clear it only after the server confirms the write:

```cpp
if (httpCode == 200) {
  if (exitPending) exitPending = false;
  processHeartbeatResponse(responseBody);
}
```

If the POST fails, the flag survives and the next heartbeat retries it. The
backend derives a stable event ID per 15-second bucket, so a retry cannot
duplicate the log entry.

## Verify

1. Deploy the function (it must return `"exitIngestion":"v2"` and
   `"accessEventsStored"`).
2. Press the switch once and watch the serial log for `SUPABASE HEARTBEAT HTTP: 200`.
3. Open Access Logs. A row titled **Push Exit Button – Exit Switch (GPIO 3)**
   appears with the timestamp, trigger source and `Granted`.
4. The **Exit Button** tab filters to the same row.

If `accessEventsStored` is greater than zero but no row appears in the app, the
row was written under a different owner: check `app_records.owner_uid` for the
new `accessEvents` record.
