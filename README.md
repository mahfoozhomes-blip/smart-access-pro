# SMART ACCESS PRO

**Secure Your Entrance. Connect Your Home.**

A progressive web app for smart entrance management: ESP32-S3 door controllers,
RFID and fingerprint access, remote unlock with controller acknowledgement, CCTV
monitoring, tenant management and secure WhatsApp invitations.

The app ships with a complete, clearly labelled **demo mode** so it runs without a
Supabase project, an ESP32 or a camera. It never presents demo data as live
hardware.

> **Live stack: Supabase, not Firebase.** Auth, database and all four Edge
> Functions run on Supabase. Sections 4 and 9 below (Firebase setup / Cloud
> Functions deploy) and `docs/database.md` describe the retired Firebase
> deployment and are kept only as migration history. For the current
> architecture, environment variables, security boundaries and deploy runbook,
> read **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)**.

---

## 1. Status: what is implemented and what needs hardware

| Area | Implemented | Needs hardware / credentials |
| --- | --- | --- |
| Premium responsive PWA, installable, offline shell | ✅ | — |
| Login, password reset, protected routes, role-based navigation | ✅ demo + Firebase Auth wiring | Firebase web config |
| Owner / family / tenant / guest permission model | ✅ enforced in UI, rules and functions | — |
| Owner dashboard, system status, quick actions | ✅ (demo data) | Live controller telemetry |
| Remote unlock command lifecycle (pending → ack) | ✅ logic + UI + function | ESP32 firmware + device token |
| RFID management (read via controller / manual UID, duplicates, disable) | ✅ UI + demo read | RC522 + firmware |
| Fingerprint metadata management | ✅ UI + demo enrollment | R307S + firmware (templates stay on sensor) |
| Tenant management with floor, entrance, validity, camera grants | ✅ | Firestore in live mode |
| WhatsApp / native-share invitations with expiry and revocation | ✅ UI + token flow | Cloud Functions for redemption |
| Access event stream, filters, sorting, pagination, CSV | ✅ | Server events in live mode |
| Camera integration (RTSP/ONVIF → gateway → WebRTC/HLS) | ✅ metadata, player, placeholders | go2rtc/MediaMTX, real cameras |
| Video intercom with two-way audio | ⚠️ UI + session notes only | Gateway with audio, TURN |
| Alexa / Sinric Pro coordination | 📄 documented, **not integrated** | Firmware inspection + migration |
| Multi-floor / multi-controller | ✅ architecture + per-entrance controllers | Additional ESP32s |
| Firestore schema, rules, indexes, Cloud Functions | ✅ source | Firebase project |
| Automated tests | ✅ 28 unit tests (permissions, unlock lifecycle) | — |

Legend: ✅ implemented · ⚠️ partial / UI only · 📄 documentation only.

**Never claimed:** that a door is physically open, that a fingerprint template is
in Firebase, that a demo enrollment touched a sensor, that a camera feed is live
before a gateway confirms it, or that Alexa controls this backend.

---

## 2. Quick start (demo mode)

Requirements: Node 18+ (or Bun) and a modern browser.

```bash
bun install          # or: npm install
bun run dev          # http://127.0.0.1:5173
```

No `.env` file is required: with no Firebase credentials the app starts in demo
mode with realistic sample data and an amber "Demo mode" banner.

### Demo accounts

| Role | Email | Password |
| --- | --- | --- |
| Owner / Super Admin | `owner@smartaccess.pro` | `demo1234` |
| Parent / Family | `dad@smartaccess.pro` | `demo1234` |
| Parent / Family | `mom@smartaccess.pro` | `demo1234` |
| Tenant | `tenant@smartaccess.pro` | `demo1234` |
| Guest | `guest@smartaccess.pro` | `demo1234` |

The login screen also offers one-click demo sign-in. Demo data is stored in
`localStorage` (`smart-access-pro.demo.db.v1`) and can be reset in
**Settings → Demo data**.

Try: Owner → Remote Access → Unlock (confirmation → pending → simulated
acknowledgement), Access Stream filters/CSV, Fingerprints → Add (simulated
enrollment), Invitations → generate link → WhatsApp, Settings → permissions and
data source.

### Scripts

```bash
bun run dev        # dev server on 127.0.0.1
bun run typecheck  # tsc --noEmit
bun run test       # vitest (permissions + unlock lifecycle)
bun run build      # typecheck + production build to dist/
bun run preview    # preview the production build
```

---

## 3. Environment variables

Copy `.env.example` to `.env.local`. All values are optional; missing Firebase
credentials keep the app in demo mode. Never commit real credentials.

| Variable | Purpose |
| --- | --- |
| `VITE_DEMO_MODE` | `true` forces demo mode even with Firebase config |
| `VITE_FIREBASE_API_KEY` / `_AUTH_DOMAIN` / `_PROJECT_ID` / `_STORAGE_BUCKET` / `_MESSAGING_SENDER_ID` / `_APP_ID` | Firebase web app config |
| `VITE_FIREBASE_DATABASE_URL` | Optional Realtime Database (reserved; denied to clients) |
| `VITE_API_BASE_URL` | Cloud Functions base URL, e.g. `https://us-central1-<project>.cloudfunctions.net` |
| `VITE_APP_ORIGIN` | Public site origin used inside invitation links |
| `VITE_STREAM_GATEWAY_URL` | Public go2rtc/MediaMTX base, used to show gateway status |
| `VITE_INTERCOM_ENABLED` | Reveals the (honest) intercom card; does not add audio |

Server-side function environment (Firebase Functions config / secrets):

| Variable | Purpose |
| --- | --- |
| `APP_ORIGIN` | Comma-separated allowed browser origins for mutating APIs |
| `BOOTSTRAP_TOKEN` | One-time bootstrap secret for the seeding endpoint |

---

## 4. Firebase setup (live mode)

1. **Create a project** in the [Firebase console](https://console.firebase.google.com) and add a **Web app**.
2. Copy the web config values into `.env.local`.
3. **Authentication** → Sign-in method → enable **Email/Password**. Create the
   owner account (or let the owner sign up and then bootstrap the profile).
4. **Firestore Database** → create in production mode, choose a region.
5. Install the Firebase CLI and log in:

   ```bash
   npm i -g firebase-tools
   firebase login
   firebase use --add        # select your project
   ```

6. Deploy rules, indexes, functions and hosting:

   ```bash
   cd functions && npm install && npm run build && cd ..
   firebase deploy --only firestore:rules,firestore:indexes
   firebase functions:secrets:set BOOTSTRAP_TOKEN     # any long random value
   firebase deploy --only functions
   bun run build
   firebase deploy --only hosting
   ```

7. **Bootstrap the building** (creates floor, entrance, controller record,
   device token hash and owner profile):

   ```bash
   curl -X POST https://us-central1-<project>.cloudfunctions.net/apiBootstrap \
     -H "Content-Type: application/json" \
     -H "x-bootstrap-token: $BOOTSTRAP_TOKEN" \
     -d '{"ownerEmail":"you@example.com","ownerName":"Building Owner","buildingName":"Haddad Residence"}'
   ```

   The response contains `deviceToken` **once**. Flash it into the ESP32. After
   bootstrapping, delete the `BOOTSTRAP_TOKEN` secret
   (`firebase functions:secrets:destroy BOOTSTRAP_TOKEN`) or redeploy without it,
   so the endpoint returns 503.

8. Set the functions `APP_ORIGIN` (e.g. `https://your-site.web.app`) and the web
   `VITE_API_BASE_URL` / `VITE_APP_ORIGIN`, then redeploy.

9. Sign in. Accounts without a `users/{uid}` profile see **“Account awaiting
   approval”** — roles are never inferred from a self-signup.

### Firestore collections

See [`docs/database.md`](docs/database.md) for every collection, field, index and
access rule rationale.

---

## 5. ESP32-S3 integration

The current hardware/firmware (ESP32-S3 N16R8, RC522, R307S, active-LOW relay,
fail-safe maglock, SSD1306, joystick, buzzer, RGB LED, Sinric Pro) is treated as
existing and is not modified by this repository.

Contract summary (full details in [`docs/esp32-protocol.md`](docs/esp32-protocol.md)):

- `POST /apiDeviceHeartbeat` every 30 s (status, firmware, lock state).
- `GET /apiDeviceCommands` every 1–2 s → expiring `remote-unlock` commands.
- `POST /apiDeviceAck` once per command (`success` / `failed`).
- `GET /apiDeviceEnrollmentPoll` + `POST /apiDeviceEnrollmentResult` for real
  fingerprint/RFID enrollment.

Non-negotiable firmware rules:

- Fingerprint templates stay in the R307S; only the slot ID is reported.
- Local RFID/fingerprint access works without internet.
- Commands expire after 20 s; expired or duplicate commands never activate the
  relay.
- The relay release duration is firmware-owned (≈3 s) and never indefinite.
- Fail-safe: any error leaves the lock energised.
- Emergency exit / fire-safety release stays independent.

Remote unlock succeeds in the UI **only** after the controller acknowledges.

---

## 6. Camera integration

Browsers cannot play RTSP. Existing cameras go through **go2rtc** or **MediaMTX**,
which publish WebRTC (preferred) or HLS. The app stores only a public,
credential-free viewer URL; RTSP credentials belong in `cameraSecrets` (denied to
all clients) on the gateway/server.

Full configuration, ONVIF/NVR mapping, status verification and the details needed
from the site owner: [`docs/camera-gateway.md`](docs/camera-gateway.md).

Without a configured stream the app shows an explicit placeholder — never fake
video.

---

## 7. Security model

- **Roles**: owner, parent, tenant, guest, with a single matrix used by the UI
  (`src/lib/permissions.ts`), Firestore rules and Cloud Functions
  (`functions/src/permissions.ts`).
- **Backend authorisation** on every unlock: role, entrance scope, tenancy
  validity, tenant switch, firmware capability, device liveness, rate limit
  (5 requests/minute/user), 20 s command TTL, single-use acknowledgement.
- **Secrets**: device tokens are stored hashed; device and camera secrets live in
  collections denied to all clients; no credentials in browser storage or
  service-worker caches.
- **Events**: access events and unlock commands are written by Cloud Functions
  only (rules deny client writes).
- **Invitations**: random tokens, expiry, max uses, revocation, single-purpose —
  never device credentials.
- **PWA**: caches static assets only; `/api/*`, cross-origin requests and
  non-GET requests bypass the cache.

Automated coverage: `src/lib/permissions.test.ts` (role matrix, entrance and
camera scoping, unlock pre-checks, navigation) and `src/lib/unlock.test.ts`
(expiry, replay, wrong-device, wrong-command, duplicate ack, device failure).

---

## 8. Project structure

```
index.html                  PWA entry, manifest + theme
public/                     manifest, icons, offline page, service worker
src/
  App.tsx                   routing, guards, approval/404 screens
  components/               Icon set, design system, method badge, layout shell
  data/demoSeed.ts          labelled demo dataset
  hooks/                    install prompt, service-worker update
  lib/                      types, permissions, unlock state machine, scope, format, env
  pages/                    login, dashboards, remote access, cameras, events,
                            devices, fingerprints, RFID, tenants, invitations,
                            invite acceptance, settings
  services/                 repository abstraction (demo + Firestore), device API,
                            unlock/enrollment workflows
  state/AppProvider.tsx     auth + data + mutations
functions/                  Cloud Functions (device API, invitations, cleanup, bootstrap)
docs/                       protocol, camera gateway, Alexa/Sinric, database, checklist
firestore.rules             role-based security rules
firestore.indexes.json      composite indexes
firebase.json               hosting rewrites, headers, emulators
```

---

## 9. Deployment

### Frontend (Firebase Hosting)

`firebase.json` rewrites `/api/device/unlock`, `/api/device/enrollment`,
`/api/invitations` and `/api/invitations/redeem` to Cloud Functions and serves
the SPA for everything else.

```bash
bun run build
firebase deploy --only hosting
```

Security headers (nosniff, referrer policy, frame options, permissions policy) and
cache rules for hashed assets are configured. Any static host works for the
frontend if you point `VITE_API_BASE_URL` at the functions directly; the SPA needs
a fallback rewrite to `index.html`.

### Functions

Set `APP_ORIGIN`, deploy with Node 20. Required APIs: Cloud Functions, Firestore,
Authentication, Cloud Scheduler (for the two scheduled watchdogs).

### PWA installation

- HTTPS (or localhost) is required for installability and service workers.
- Chrome/Edge/Android: install prompt in **Settings → Installable app** or browser
  menu.
- iOS Safari: Share → Add to Home Screen.
- Updates never swap assets mid-session; the shell shows "Reload to update".

---

## 10. Required external credentials and services

**For demo mode:** none.

**For a live deployment:**

1. Firebase project (Auth, Firestore, Functions, Hosting, Scheduler).
2. Firebase web app config (public identifiers) in `.env.local`.
3. Owner Firebase Auth account + bootstrap run.
4. Cloud Functions environment: `APP_ORIGIN`, one-time `BOOTSTRAP_TOKEN`.
5. ESP32-S3 controller with the device ID/token flashed and SNTP configured.
6. go2rtc or MediaMTX gateway + camera/NVR details (brand, RTSP path, ONVIF
   support, channel map, viewer-only credentials).
7. Optional: TURN server (coturn) and an audio-capable door station for intercom.
8. Optional: WhatsApp Business / Cloud API account if invitations should be sent
   by a server instead of `wa.me`.

Credentials that must **never** appear in this repo or the browser: Firebase
service-account keys, device tokens, RTSP passwords, Sinric Pro keys, TURN secrets.

---

## 11. Known limitations (intentional, documented)

- Demo mode simulates unlock acknowledgement and enrollment; it never touches
  hardware.
- Access events are authorisation events, not confirmed entries/exits — no door or
  exit sensor is fitted, and no entry counts are invented.
- Camera `online` status requires a gateway health check; the browser cannot
  verify a stream.
- Video intercom audio and Sinric Pro/Alexa integration are documented but not
  active.
- Live-mode invitation **redemption** runs in Cloud Functions; the invitation
  preview page therefore asks anonymous visitors to sign in.
- Tenant self-service profile editing and push notifications are not implemented;
  notification toggles are local preferences only.

Testing guide: [`docs/testing-checklist.md`](docs/testing-checklist.md).
```
