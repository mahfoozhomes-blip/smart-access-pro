# Testing checklist

Legend: ✅ verified in this build · ⚙️ requires Firebase project · 🔌 requires hardware · 📄 documented only.

## 1. Automated

| Check | Command | Result |
| --- | --- | --- |
| TypeScript (frontend, strict) | `bun run typecheck` | ✅ |
| Unit tests | `bun run test` | ✅ 28 tests in 2 files |
| Production build | `bun run build` | ✅ |
| Functions build | `cd functions && npm run build` | ✅ (TypeScript only) |
| Firestore rules emulator tests | — | ❌ not written; verify with the emulator before production |

Covered by tests:

- Role matrix for owner/parent/tenant/guest, disabled accounts, extra permissions.
- Entrance scoping (owner wildcard, tenant restrictions).
- Camera visibility (role + assignment + tenancy grants).
- Unlock pre-checks: permission, tenant switch, offline device, wrong entrance, missing capability, signed out.
- Command creation: unique IDs, 20 s TTL.
- Acknowledgement: matching success, wrong device, wrong command, post-expiry, replay (pre-request timestamp), device failure, duplicate ack.
- Watchdog expiry.
- Navigation filtering per role.

## 2. Demo mode (no credentials)

| Item | Expected | State |
| --- | --- | --- |
| Landing on `/` signed out | Redirect to `/login` | ✅ |
| Demo sign-in as owner | Dashboard loads with labelled demo data | ✅ |
| Demo sign-in as tenant | Tenant dashboard only; no admin nav | ✅ |
| Demo sign-in as guest | Guest view; no remote unlock | ✅ |
| Wrong password | Inline error, no session | ✅ |
| Session persistence | Reload keeps the demo account | ✅ |
| Demo banner | Visible on every screen; nothing claims hardware control | ✅ |
| Reset demo data | Sample dataset restored | ✅ |
| Sign out | Returns to login, session cleared | ✅ |

## 3. Remote unlock

| Case | Expected | State |
| --- | --- | --- |
| Confirmation step | Cannot unlock without confirming | ✅ |
| Pending state | Spinner until the command resolves | ✅ |
| Success wording | Only after acknowledgement; mentions timed release | ✅ |
| Offline controller | Button disabled with explanation, no command created | ✅ |
| Tenant switch off | Blocked with "remote access is switched off" | ✅ |
| Expiry | Marks command expired; never "unlocked" | ✅ (logic + UI) |
| History | Command list shows acknowledged/failed/expired | ✅ |
| Real ESP32 round trip | Ack arrives from hardware | 🔌 |

## 4. Credentials

| Case | Expected | State |
| --- | --- | --- |
| Fingerprint table | Label, person, role, entrance, date, status | ✅ |
| Add fingerprint with controller offline | Blocked, no record created | ✅ |
| Enrollment success | Metadata saved; template never uploaded | ✅ demo simulation |
| Rename/reassign | Metadata only; explicit copy | ✅ |
| Disable/enable | Status flips and persists | ✅ |
| Remove | Confirmation dialog + record deleted | ✅ |
| RFID duplicate UID | Rejected with the existing card name | ✅ |
| Manual UID | Validated, marked "manual" | ✅ |
| Unknown card surfaced | Warning with assign action | ✅ |
| Real RC522 read / R307S enrollment | Hardware workflow | 🔌 |

## 5. Tenants, invitations, events

| Case | Expected | State |
| --- | --- | --- |
| Add tenant validation | Name, email, entrance, date order | ✅ |
| Revoke access | Status disabled + remote permission off | ✅ |
| Delete tenant | Confirmation; credentials untouched note | ✅ |
| Invitation creation | Token, expiry, max uses, permission | ✅ |
| WhatsApp share | `wa.me` opens with prefilled message, digits only | ✅ |
| Native share | Uses `navigator.share` when available | ✅ |
| Copy link | Clipboard + toast | ✅ |
| Revoke invitation | Status revoked; preview shows revoked | ✅ |
| Expired/used invitation | Preview blocked | ✅ |
| Invitation preview | Details + CTA, no credentials in link | ✅ |
| Event filters | Date, entrance, method, result, search | ✅ |
| Sorting / pagination | Toggles and page bounds | ✅ |
| CSV export | Escaped, BOM, filtered rows | ✅ |
| Tenant event scoping | Only own events | ✅ |

## 6. Cameras

| Case | Expected | State |
| --- | --- | --- |
| Unconfigured camera | Explicit placeholder labelled demo/waiting | ✅ |
| Configured stream | Gateway page embedded (WebRTC) or HLS `<video>` | ✅ code path |
| Add/edit camera validation | Name, entrance, URL scheme | ✅ |
| Delete camera | Confirmation; record removed | ✅ |
| Real gateway stream | Video plays; status verified by gateway | 🔌 |
| Audio / intercom | Not claimed; requires gateway + mic + TURN | 📄 |

## 7. PWA

| Case | Expected | State |
| --- | --- | --- |
| Manifest + icons | Installable on HTTPS/localhost | ✅ |
| Service worker | Caches shell only; API/auth/streams bypass | ✅ |
| Offline navigation | Cached shell or offline page | ✅ |
| Update available | Banner with explicit reload | ✅ |
| Responsive layout | Sidebar ≥1024 px, bottom nav below, touch targets | ✅ |

## 8. Live mode (⚙️)

Not executed here: no Firebase project, ESP32 or camera was connected.

1. Deploy rules/indexes/functions; run `apiBootstrap`; flash the device token.
2. Sign in as the owner → dashboard shows the controller offline until the first
   heartbeat, then online.
3. Remove `users/{uid}` for a test account → "Account awaiting approval".
4. Sign in as a tenant and confirm: no admin pages, only own events; direct URL
   `/devices` returns "Permission required"; Firestore reads are denied by rules.
5. Trigger remote unlock from two accounts; verify rate limiting (5/min) and that
   a tenant with an expired tenancy is refused by the function even if the UI were
   bypassed.
6. Disconnect the ESP32 mid-unlock → command expires, UI shows "not confirmed",
   device turns offline after the watchdog.
7. Attempt an acknowledgement with another device's token → `403 device-mismatch`.
8. Attempt a second acknowledgement → `409 not-pending`.
9. Verify Firestore rules: client write to `accessEvents`/`unlockCommands`/
   `deviceSecrets` fails; tenant cannot read another tenant's events.
10. Camera: provision a go2rtc stream, set `viewerUrl`, confirm the iframe plays
    and status flips only when the gateway health check says so.

## 9. Security review items

| Item | State |
| --- | --- |
| No secrets in client bundle or repo | ✅ (env example only) |
| Device/camera secrets denied by rules | ✅ |
| Server-side permission checks on every mutation | ✅ (functions + rules) |
| Expiring, single-use unlock commands | ✅ |
| Replay protection in app logic | ✅ |
| Emergency exit untouched | ✅ (documented; verify on hardware) |
| Fingerprint templates never uploaded | ✅ (architecture + docs) |
| `BOOTSTRAP_TOKEN` removed after setup | manual step — document and check |

## 10. Not verified in this environment

- Real Firebase Authentication, Firestore rules enforcement and Cloud Functions deployment.
- Real ESP32 heartbeat/ack/enrollment.
- Real camera stream playback and audio.
- Sinric Pro / Alexa interaction.
- Accessibility audit and multi-browser matrix (only structural checks and semantic HTML/ARIA were authored).
