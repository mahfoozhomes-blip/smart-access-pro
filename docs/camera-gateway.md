# Camera gateway integration (CCTV / NVR / DVR)

The PWA never plays RTSP directly — browsers cannot. Existing cameras are exposed
through a small streaming gateway that converts RTSP/ONVIF to WebRTC (low
latency, preferred) or HLS (fallback).

```
IP camera / NVR ──RTSP──► go2rtc or MediaMTX ──WebRTC/HLS──► PWA (iframe or <video>)
                                   ▲
                     credentials live only here / server-side
```

## 1. Data model

`cameras/{cameraId}` (readable by authorised users):

| Field | Purpose |
| --- | --- |
| `name`, `entranceId`, `floorId` | Placement and scoping |
| `adapter` | `go2rtc`, `mediamtx`, `onvif`, `generic` |
| `protocol` | `rtsp`, `onvif`, `hls`, `webrtc` |
| `streamConfigured` | True only once a viewer URL has been provisioned |
| `viewerUrl` | **Public, credential-free** gateway viewer page |
| `audioEnabled` | Whether the camera has an audio track (UI hint only) |
| `status` | `online` / `offline` / `unknown` / `unconfigured` |

`cameraSecrets/{cameraId}` (denied to every client by rules):

```json
{
  "rtspUrl": "rtsp://user:pass@192.168.1.60:554/stream1",
  "username": "viewer",
  "password": "…",
  "gatewayStreamName": "main-gate",
  "nvrChannel": 3
}
```

Nothing in `cameraSecrets` is ever returned to the browser, cached by the service
worker, or written to an invitation link.

## 2. go2rtc example

`go2rtc.yaml` on the gateway host:

```yaml
api:
  listen: ":1984"
webrtc:
  listen: ":8555"
  candidates:
    - stun:8555
streams:
  main-gate: rtsp://viewer:PASSWORD@192.168.1.60:554/stream1
  lobby:     rtsp://viewer:PASSWORD@192.168.1.61:554/Streaming/Channels/101
  floor-2:   rtsp://viewer:PASSWORD@192.168.1.62:554/cam/realmonitor?channel=1&subtype=0
```

Viewer URL to store in `cameras/{id}.viewerUrl`:

```
https://gateway.example.com/stream.html?src=main-gate&mode=webrtc
```

The app embeds this page in an iframe (fullscreen handled by the gateway player).

## 3. MediaMTX example

`mediamtx.yml`:

```yaml
paths:
  main-gate:
    source: rtsp://viewer:PASSWORD@192.168.1.60:554/stream1
  lobby:
    source: rtsp://viewer:PASSWORD@192.168.1.61:554/Streaming/Channels/101
```

Viewer URL (MediaMTX WebRTC page):

```
https://gateway.example.com/main-gate
```

MediaMTX also offers HLS at `/main-gate/index.m3u8`. Native HLS playback works in
Safari/iOS; Chrome/Android need a gateway page or an HLS player, so prefer the
WebRTC page.

## 4. ONVIF and NVR/DVR

- ONVIF cameras: use the ONVIF profile to fetch the RTSP URI, then add it to the
  gateway as a stream. Discovery happens server-side; the app only stores
  metadata.
- NVR/DVR: map the recorder channel to the vendor's RTSP template
  (Hikvision `/Streaming/Channels/101`, Dahua
  `/cam/realmonitor?channel=3&subtype=0`, etc.). Keep a per-brand adapter entry
  in the gateway mapping rather than in the PWA.
- Sub-streams are recommended for the app (lower bandwidth); mainstream for
  recording. Store them as separate gateway stream names if needed.

## 5. Status verification

The app cannot prove a stream works from the browser. Set `status` only from a
gateway health check (scheduled Cloud Function calling the gateway API, or the
gateway's own webhook):

- `online` — gateway confirms the stream is publishing.
- `offline` — gateway reports the source down.
- `unknown` — configured but not yet verified.
- `unconfigured` — no `viewerUrl`.

A saved URL therefore shows **"Awaiting gateway health confirmation"**, never a
fake live badge.

## 6. Audio and video intercom

Two-way audio requires:

1. a camera with a microphone/speaker (or a door station with audio),
2. a gateway that bridges audio (go2rtc with `audio: true`, MediaMTX with audio
   enabled),
3. an HTTPS origin (microphone access requires a secure context),
4. STUN, and TURN when clients are behind symmetric NAT.

Call signalling uses WebRTC; Firebase would carry only session metadata
(offer/answer/ICE), never media frames. `VITE_INTERCOM_ENABLED=true` only reveals
the intercom card — it does not add audio. Until the chain above exists, the UI
states that audio is not active.

## 7. Firewall and deployment checklist

- Expose only the gateway HTTPS port (443) and WebRTC ports (e.g. TCP/UDP 8555).
- Keep camera and gateway management ports off the internet.
- Put the gateway behind the same TLS-terminating proxy as the site.
- Restrict who can read `cameras/*` (rules scope by entrance).
- Set `VITE_STREAM_GATEWAY_URL` so the UI can show that a gateway is configured.

## 8. What is needed to activate a camera

Collect these from the site owner before integration:

- Camera brand/model and firmware (for RTSP template and ONVIF support).
- IP address, RTSP port, stream path, and a **viewer-only** account.
- Whether an NVR/DVR is used and which channel maps to which entrance.
- Codec (H.264 required for WebRTC), resolution and bitrate.
- Audio capability, and whether a bidirectional door station exists.
- Network path to the gateway host and any required port forwards.
- Legal/consent requirements for recording and remote viewing.

Until all of that is provided, the app shows an explicitly labelled placeholder.
