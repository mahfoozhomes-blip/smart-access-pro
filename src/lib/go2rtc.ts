import type { CameraConfig } from './types';

export type Go2rtcConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error';

export interface Go2rtcTarget {
  /** API base, without the trailing `/api`. */
  apiUrl: string;
  /** go2rtc stream name passed as `src`. */
  src: string;
}

export interface Go2rtcStatus {
  state: Go2rtcConnectionState;
  detail?: string;
}

/**
 * Two-way audio is only possible when the browser itself owns the WebRTC
 * session: go2rtc's iframe viewer cannot request the microphone from a
 * cross-origin parent. A target is therefore resolved from the explicit
 * `webrtcUrl`/`webrtcSrc` fields first, then from a go2rtc viewer URL.
 */
export function resolveGo2rtcTarget(
  camera: Pick<CameraConfig, 'viewerUrl' | 'webrtcUrl' | 'webrtcSrc'> | null | undefined,
): Go2rtcTarget | null {
  if (!camera) return null;

  const explicitSrc = (camera.webrtcSrc ?? '').trim();
  const explicitUrl = normalizeApiUrl(camera.webrtcUrl ?? '');
  if (explicitSrc && explicitUrl) return { apiUrl: explicitUrl, src: explicitSrc };

  const viewer = parseViewer(camera.viewerUrl);
  if (viewer) {
    if (explicitSrc) return { apiUrl: viewer.apiUrl, src: explicitSrc };
    if (viewer.src) return { apiUrl: viewer.apiUrl, src: viewer.src };
  }

  if (explicitSrc && camera.viewerUrl) {
    const fallback = parseViewerBase(camera.viewerUrl);
    if (fallback) return { apiUrl: fallback, src: explicitSrc };
  }

  return null;
}

export function go2rtcWebSocketUrl(target: Go2rtcTarget): string {
  const url = new URL(target.apiUrl, window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  let basePath = url.pathname.replace(/\/+$/, '');
  if (/\/api$/i.test(basePath)) basePath = basePath.slice(0, -4);
  url.pathname = `${basePath}/api/ws`;
  url.search = new URLSearchParams({ src: target.src }).toString();
  url.hash = '';
  return url.toString();
}

/**
 * An HTTPS page cannot open a plain `ws://` socket to a private LAN address.
 * Return a user-facing explanation instead of failing silently in the console.
 */
export function mixedContentReason(target: Go2rtcTarget | null): string | null {
  if (!target || typeof window === 'undefined') return null;
  if (window.location.protocol !== 'https:') return null;
  try {
    const api = new URL(target.apiUrl, window.location.href);
    if (api.protocol !== 'http:') return null;
    const host = api.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return null;
    return 'This page is served over HTTPS but the go2rtc API uses plain HTTP, so the browser blocks the WebRTC socket. Use an HTTPS/wss gateway URL, or open the app over local HTTP on the same network.';
  } catch {
    return null;
  }
}

function normalizeApiUrl(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  try {
    const url = new URL(value, window.location.href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    let path = url.pathname.replace(/\/+$/, '');
    // Accept a pasted viewer URL as well as an API base.
    if (/\/(?:stream|webrtc)\.html$/i.test(path)) path = path.replace(/\/[^/]*$/, '');
    return `${url.origin}${path}`;
  } catch {
    return '';
  }
}

function parseViewer(
  raw: string | null | undefined,
): { apiUrl: string; src: string } | null {
  if (!raw) return null;
  const value = raw.trim();
  // The newer go2rtc UI keeps the selection in the hash: `#/stream/<name>`.
  const hashSrc = decodeSrc(value.match(/#\/?(?:streams?|webrtc)\/([^/?#&]+)/i)?.[1]);
  try {
    const url = new URL(value, window.location.origin);
    if (!/^https?:$/.test(url.protocol)) return null;
    const querySrc = (url.searchParams.get('src') ?? '').trim();
    const src = querySrc || hashSrc;
    if (!src) return null;
    const path = url.pathname;
    const isViewerPage =
      /\/(?:stream|webrtc)\.html$/i.test(path) ||
      /\.html?$/i.test(path) ||
      Boolean(hashSrc);
    if (!isViewerPage) return null;
    const basePath = path.replace(/\/[^/]*$/, '');
    return { apiUrl: `${url.origin}${basePath}`, src };
  } catch {
    return null;
  }
}

function decodeSrc(value: string | undefined): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value).trim();
  } catch {
    return value.trim();
  }
}

/**
 * The first m=audio section in the answer corresponds to the microphone
 * transceiver we added first. `recvonly`/`sendrecv` means the gateway will
 * accept our voice; `inactive`, `sendonly` or a zero port means it will not.
 */
function micDirectionInAnswer(sdp: string): 'unknown' | 'accepted' | 'rejected' {
  const audioSection = sdp.split(/\r?\nm=/).find((section) => /^audio\s/i.test(section));
  if (!audioSection) return 'unknown';
  if (/^audio\s+0\s/i.test(audioSection)) return 'rejected';
  const direction = audioSection.match(/a=(sendrecv|sendonly|recvonly|inactive)/i)?.[1]?.toLowerCase();
  if (direction === 'recvonly' || direction === 'sendrecv') return 'accepted';
  if (direction === 'inactive' || direction === 'sendonly') return 'rejected';
  return 'unknown';
}

function parseViewerBase(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    const url = new URL(raw, window.location.origin);
    if (!/^https?:$/.test(url.protocol)) return '';
    const basePath = /\/(?:stream|webrtc)\.html$/i.test(url.pathname)
      ? url.pathname.replace(/\/[^/]*$/, '')
      : '';
    return `${url.origin}${basePath}`;
  } catch {
    return '';
  }
}

/**
 * Minimal go2rtc WebRTC client (the same handshake its webrtc.html uses), with
 * one important difference: the caller passes a microphone MediaStream, so the
 * send-only audio m-line is part of the offer and voice really reaches the
 * door station. Recreating the session when the mic is toggled avoids a
 * renegotiation race with older go2rtc versions.
 */
export class Go2rtcSession {
  private pc: RTCPeerConnection | null = null;
  private ws: WebSocket | null = null;
  private remoteStream = new MediaStream();
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private remoteDescriptionSet = false;
  private closed = false;
  private state: Go2rtcConnectionState = 'disconnected';
  private micBackchannel: 'unknown' | 'accepted' | 'rejected' = 'unknown';
  private wasConnected = false;
  private timeoutId: number | null = null;

  constructor(
    private readonly target: Go2rtcTarget,
    private readonly video: HTMLVideoElement,
    private readonly micStream: MediaStream | null,
    private readonly onStatus: (status: Go2rtcStatus) => void,
  ) {}

  connect(): void {
    this.teardown(false);
    this.closed = false;
    this.remoteDescriptionSet = false;
    this.micBackchannel = 'unknown';
    this.wasConnected = false;
    this.pendingCandidates = [];
    this.remoteStream = new MediaStream();
    this.emit('connecting');

    const pc = new RTCPeerConnection({
      iceServers: [
        { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
      ],
    });
    this.pc = pc;

    // Send-only audio first (when talking), then receive video and audio.
    for (const track of this.micStream?.getAudioTracks() ?? []) {
      pc.addTransceiver(track, { direction: 'sendonly' });
    }
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });

    this.video.srcObject = this.remoteStream;
    this.video.autoplay = true;
    this.video.playsInline = true;

    pc.ontrack = (event) => {
      if (this.closed) return;
      // go2rtc can attach separate stream ids to its tracks. Aggregate every
      // received track into one MediaStream so audio does not overwrite video.
      const incoming = event.streams[0]?.getTracks() ?? [event.track];
      for (const track of incoming) {
        if (!this.remoteStream.getTracks().some((existing) => existing.id === track.id)) {
          this.remoteStream.addTrack(track);
        }
      }
      this.video.srcObject = this.remoteStream;
      void this.video.play().catch(() => undefined);
    };

    pc.onicecandidate = (event) => {
      if (!event.candidate || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.ws.send(JSON.stringify({ type: 'webrtc/candidate', value: event.candidate.candidate }));
    };

    pc.onconnectionstatechange = () => {
      if (this.closed || !this.pc) return;
      const connection = this.pc.connectionState;
      if (connection === 'connected') {
        this.clearTimeout();
        this.wasConnected = true;
        this.emit(
          'connected',
          this.micBackchannel === 'rejected'
            ? 'Connected, but the gateway did not accept the microphone track. The camera or stream has no speaker backchannel; video and incoming audio still work.'
            : undefined,
        );
        void this.video.play().catch(() => undefined);
      } else if (connection === 'failed') {
        this.fail('The WebRTC connection failed. Check that the go2rtc API is reachable and that the stream name is correct.');
      } else if (connection === 'disconnected') {
        this.emit('disconnected', 'The gateway paused the media connection. Trying to recover…');
      }
    };

    let ws: WebSocket;
    try {
      ws = new WebSocket(go2rtcWebSocketUrl(this.target));
    } catch {
      this.fail('The go2rtc WebSocket URL is invalid. Check the API URL in the camera settings.');
      return;
    }
    this.ws = ws;

    this.timeoutId = window.setTimeout(() => {
      if (!this.closed && this.state !== 'connected') {
        this.fail('The go2rtc gateway did not answer within 15 seconds. Check the API URL, the stream name and that the gateway is reachable on this network.');
      }
    }, 15_000);

    ws.onopen = () => {
      void (async () => {
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(
            JSON.stringify({
              type: 'webrtc/offer',
              value: pc.localDescription?.sdp ?? offer.sdp ?? '',
            }),
          );
        } catch {
          this.fail('The browser could not create a WebRTC offer for this gateway.');
        }
      })();
    };

    ws.onmessage = (event) => {
      void this.handleMessage(String(event.data));
    };

    ws.onerror = () => {
      if (!this.closed && this.state !== 'connected') {
        this.fail('Could not reach the go2rtc WebSocket. Check that the API URL and port are correct and the gateway allows this origin.');
      }
    };

    ws.onclose = () => {
      if (this.closed) return;
      if (!this.wasConnected) {
        this.fail('The go2rtc gateway closed the WebRTC connection before media started.');
      } else {
        this.emit('disconnected', 'The gateway closed the connection. Press Retry to reconnect.');
      }
    };
  }

  setMuted(muted: boolean): void {
    this.video.muted = muted;
    if (!muted) void this.video.play().catch(() => undefined);
  }

  close(): void {
    // Silent: callers that need a UI state change set it themselves (camera
    // switch, End Call). This avoids state updates during effect cleanup.
    this.teardown(false);
  }

  private async handleMessage(raw: string): Promise<void> {
    if (!this.pc || this.closed) return;
    let message: { type?: unknown; value?: unknown };
    try {
      message = JSON.parse(raw) as { type?: unknown; value?: unknown };
    } catch {
      return;
    }

    if (message.type === 'webrtc/answer' && typeof message.value === 'string') {
      try {
        await this.pc.setRemoteDescription({ type: 'answer', sdp: message.value });
        this.remoteDescriptionSet = true;
        if (this.micStream?.getAudioTracks().length) {
          this.micBackchannel = micDirectionInAnswer(message.value);
        }
        for (const candidate of this.pendingCandidates.splice(0)) {
          await this.pc.addIceCandidate(candidate).catch(() => undefined);
        }
      } catch {
        this.fail('The gateway returned an invalid WebRTC answer.');
      }
      return;
    }

    if (message.type === 'webrtc/candidate' && typeof message.value === 'string') {
      const candidate: RTCIceCandidateInit = { candidate: message.value, sdpMid: '0' };
      if (!this.remoteDescriptionSet) {
        this.pendingCandidates.push(candidate);
        return;
      }
      await this.pc.addIceCandidate(candidate).catch(() => undefined);
    }
  }

  private fail(detail: string): void {
    if (this.closed) return;
    this.teardown(false);
    this.emit('error', detail);
  }

  private teardown(notify: boolean): void {
    this.closed = true;
    this.clearTimeout();
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        // already closed
      }
      this.ws = null;
    }
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onicecandidate = null;
      this.pc.onconnectionstatechange = null;
      try {
        this.pc.close();
      } catch {
        // already closed
      }
      this.pc = null;
    }
    if (this.video.srcObject === this.remoteStream) this.video.srcObject = null;
    if (notify) this.emit('disconnected');
  }

  private clearTimeout(): void {
    if (this.timeoutId !== null) {
      window.clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
  }

  private emit(state: Go2rtcConnectionState, detail?: string): void {
    this.state = state;
    this.onStatus({ state, detail });
  }
}
