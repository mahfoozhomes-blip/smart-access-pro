import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '../components/Icon';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  CopyButton,
  Field,
  IconButton,
  Input,
  Modal,
  ScreenHeader,
  Select,
  StatusPill,
  Telemetry,
  Toggle,
  useToast,
} from '../components/ui';
import { createId } from '../lib/events';
import {
  Go2rtcSession,
  mixedContentReason,
  resolveGo2rtcTarget,
  type Go2rtcStatus,
} from '../lib/go2rtc';
import { can } from '../lib/permissions';
import { visibleCameras } from '../lib/scope';
import { relativeTime } from '../lib/format';
import type { CameraConfig, CameraProtocol } from '../lib/types';
import { unlockResultLabel } from '../lib/unlock';
import type { UnlockOutcome } from '../services/unlockService';
import { useAuth, useData } from '../state/AppProvider';

const PROTOCOLS: { value: CameraProtocol; label: string }[] = [
  { value: 'rtsp', label: 'RTSP' },
  { value: 'onvif', label: 'ONVIF' },
  { value: 'hls', label: 'HLS' },
  { value: 'webrtc', label: 'WebRTC' },
];

const ADAPTERS = ['go2rtc', 'mediamtx', 'onvif', 'generic'];

export function Cameras() {
  const { user, demoMode } = useAuth();
  const data = useData();
  const toast = useToast();
  const navigate = useNavigate();
  const panelRef = useRef<HTMLDivElement>(null);

  const cameras = useMemo(() => visibleCameras(user, data.cameras, data.tenant), [data.cameras, data.tenant, user]);
  const manageable = can(user, 'cameras.manage');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [outcome, setOutcome] = useState<UnlockOutcome | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<CameraConfig | null>(null);
  const [deleting, setDeleting] = useState<CameraConfig | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const [micBusy, setMicBusy] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  const [micStream, setMicStream] = useState<MediaStream | null>(null);
  const [connection, setConnection] = useState<Go2rtcStatus>({ state: 'disconnected' });
  const micStreamRef = useRef<MediaStream | null>(null);
  const micRequestRef = useRef(0);
  const sessionRef = useRef<Go2rtcSession | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const camera = cameras.find((item) => item.cameraId === selectedId) ?? cameras[0];
  const directTarget = useMemo(() => resolveGo2rtcTarget(camera), [camera]);
  const playable = Boolean(camera?.streamConfigured && (camera.viewerUrl || directTarget));
  const device = data.devices.find((item) => item.entranceId === camera?.entranceId);
  const entrance = data.entrances.find((item) => item.entranceId === camera?.entranceId);
  const canUnlock = Boolean(device && device.status === 'online' && device.capabilities.remoteUnlock);

  // Audio capability is driven by the camera's own setting, not a hard-coded
  // false. Playing stream audio needs a provisioned stream; the microphone
  // additionally needs a secure origin, a browser that exposes mediaDevices and
  // a direct go2rtc WebRTC session (an embedded cross-origin page cannot ask
  // this app's origin for microphone permission).
  const secureOrigin = typeof window !== 'undefined' ? window.isSecureContext : false;
  const micApiSupported = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
  const audioConfigured = Boolean(camera?.audioEnabled);
  const audioAvailable = Boolean(camera && playable && audioConfigured && !ended);
  const mixedContent = mixedContentReason(directTarget);
  const micAvailable = Boolean(
    audioAvailable && secureOrigin && micApiSupported && directTarget && !mixedContent,
  );
  const iframeSrc = useMemo(() => buildViewerUrl(camera), [camera]);

  const speakerHint = !camera
    ? 'No camera is selected.'
    : !playable
      ? 'No gateway stream is provisioned for this camera, so there is no audio track to play.'
      : !audioConfigured
        ? 'This camera is marked as having no audio. Turn on “This camera has audio” in its settings once the gateway stream carries sound.'
        : ended
          ? 'Reconnect the stream to restore audio.'
          : speakerOn
            ? 'Mute the stream audio.'
            : 'Play the audio track from the gateway stream.';

  const micHint = !camera
    ? 'No camera is selected.'
    : !playable
      ? 'No gateway stream is provisioned, so there is no intercom channel.'
      : !audioConfigured
        ? 'This camera is marked as having no audio. Turn on “This camera has audio” in its settings.'
        : ended
          ? 'Reconnect the stream to use the intercom.'
          : !secureOrigin
            ? 'Microphone access requires a secure origin — open the app over HTTPS or localhost.'
            : !micApiSupported
              ? 'This browser does not expose microphone access, so the talk channel cannot start.'
              : mixedContent
                ? mixedContent
                : !directTarget
                  ? 'This gateway viewer is receive-only. Add the go2rtc API URL and stream name in the camera settings to enable a two-way talk channel.'
                  : micOn
                    ? connection.state === 'connected'
                      ? 'Release the microphone when you are done talking.'
                      : 'The microphone is open, but the direct stream is not connected. Retry the connection or press Mic to release it.'
                    : 'Allow microphone access and transmit your voice to the door station.';

  const releaseMic = useCallback(() => {
    micRequestRef.current += 1;
    const stream = micStreamRef.current;
    if (stream) stream.getTracks().forEach((track) => track.stop());
    micStreamRef.current = null;
    setMicStream(null);
    setMicOn(false);
  }, []);

  // A new camera, ending the call or leaving the screen must not leave the
  // microphone open in the background.
  useEffect(() => {
    releaseMic();
    setMicError(null);
    setSpeakerOn(false);
    setConnection({ state: 'disconnected' });
  }, [selectedId, ended, releaseMic]);

  useEffect(
    () => () => {
      // Invalidate a permission prompt that resolves after this screen closes.
      micRequestRef.current += 1;
      sessionRef.current?.close();
      sessionRef.current = null;
      micStreamRef.current?.getTracks().forEach((track) => track.stop());
      micStreamRef.current = null;
    },
    [],
  );

  // If the camera loses audio, loses its direct target or the stream ends
  // mid-call, close the talk channel and release the device.
  useEffect(() => {
    if (!micAvailable && micOn) releaseMic();
  }, [micAvailable, micOn, releaseMic]);

  // Own the WebRTC session directly so a send-only microphone track can be
  // negotiated. Reconnecting after a mic toggle is deliberate: it works with
  // go2rtc versions that do not handle mid-call renegotiation reliably.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !camera || !playable || ended || !directTarget) {
      sessionRef.current?.close();
      sessionRef.current = null;
      return;
    }

    const session = new Go2rtcSession(directTarget, video, micStream, (status) => {
      setConnection(status);
      setLoading(status.state === 'connecting');
    });
    sessionRef.current = session;
    setConnection({ state: 'connecting' });
    setLoading(true);
    session.setMuted(!speakerOn);
    session.connect();

    return () => {
      session.close();
      if (sessionRef.current === session) sessionRef.current = null;
    };
    // speakerOn is applied by the effect below; including it here would
    // reconnect the stream on every mute toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera?.cameraId, directTarget?.apiUrl, directTarget?.src, playable, ended, micStream]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.muted = !speakerOn;
    sessionRef.current?.setMuted(!speakerOn);
  }, [speakerOn, connection.state]);

  const toggleSpeaker = () => {
    if (!audioAvailable) return;
    const next = !speakerOn;
    setSpeakerOn(next);

    if (directTarget) {
      sessionRef.current?.setMuted(!next);
      const video = videoRef.current;
      if (video) {
        video.muted = !next;
        if (next) void video.play().catch(() => undefined);
      }
      return;
    }

    const video = videoRef.current;
    if (video) {
      video.muted = !next;
      if (next) void video.play().catch(() => undefined);
      return;
    }

    // Embedded gateway player: only a same-origin page can be muted from here.
    let controlled = false;
    try {
      const doc = iframeRef.current?.contentDocument;
      if (doc) {
        doc.querySelectorAll('video, audio').forEach((node) => {
          const media = node as HTMLMediaElement;
          media.muted = !next;
          media.volume = next ? 1 : 0;
          if (next) void media.play().catch(() => undefined);
        });
        controlled = true;
      }
    } catch {
      controlled = false;
    }
    if (!controlled) {
      toast.info(
        next ? 'Sound is handled by the gateway player' : 'Use the gateway player to mute',
        'The viewer page is served from the gateway\u2019s own origin, so its speaker control governs playback. Use the speaker button inside the stream.',
      );
    }
  };

  const toggleMic = async () => {
    if (!micAvailable || micBusy) return;
    if (micOn) {
      releaseMic();
      toast.info('Microphone released', 'The talk channel closed and this tab stopped capturing audio.');
      return;
    }
    setMicBusy(true);
    setMicError(null);
    const requestId = ++micRequestRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (requestId !== micRequestRef.current || !micAvailable) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      micStreamRef.current = stream;
      setMicStream(stream);
      setMicOn(true);
      toast.success(
        'Talk channel open',
        'Your microphone is now transmitted to the door station. Press Mic again to stop.'
      );
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const message =
        name === 'NotAllowedError' || name === 'SecurityError'
          ? 'Microphone access was blocked. Allow the microphone for this site from the browser address bar, then press Mic again.'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? 'No microphone was found. Connect one and press Mic again.'
            : name === 'NotReadableError'
              ? 'The microphone is busy in another application. Close it and press Mic again.'
              : 'The microphone could not be started on this device.';
      setMicError(message);
      toast.error('Microphone unavailable', message);
    } finally {
      setMicBusy(false);
    }
  };

  const retryDirectStream = () => {
    const session = sessionRef.current;
    if (!session) return;
    setConnection({ state: 'connecting' });
    setLoading(true);
    session.setMuted(!speakerOn);
    session.connect();
  };

  const requestFullscreen = () => {
    const element = panelRef.current;
    if (!element) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    if (element.requestFullscreen) void element.requestFullscreen().catch(() => undefined);
  };

  const handleUnlock = async () => {
    if (!device) return;
    setUnlockBusy(true);
    setOutcome(null);
    try {
      const result = await data.requestUnlock(device.deviceId);
      setOutcome(result);
      if (result.acknowledged) {
        toast.success('Controller acknowledged the unlock', demoMode ? 'Demo simulation — no relay activated.' : 'The lock self-releases after the configured duration.');
      } else {
        toast.error('Unlock not confirmed', unlockResultLabel(result.command));
      }
    } catch (err) {
      toast.error('Unlock failed', err instanceof Error ? err.message : 'The command could not be sent.');
    } finally {
      setUnlockBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await data.removeCamera(deleting.cameraId);
      toast.success('Camera removed', `${deleting.name} was removed from the configuration.`);
      setDeleting(null);
    } catch (err) {
      toast.error('Could not remove camera', err instanceof Error ? err.message : undefined);
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div>
      <ScreenHeader
        title="Live Camera"
        back={() => navigate('/')}
        actions={
          camera && playable && (!directTarget || connection.state === 'connected') ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-400/15 px-3 py-1.5 text-[10.5px] font-bold uppercase tracking-wide text-emerald-300">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" /> Live
            </span>
          ) : (
            <Badge tone="warning">
              {!camera
                ? 'No camera'
                : !playable
                  ? 'No stream'
                  : connection.state === 'connecting'
                    ? 'Connecting'
                    : 'Offline'}
            </Badge>
          )
        }
      />

      <div className="mx-auto max-w-[880px]">
        <div
          ref={panelRef}
          className="camera-frame hud relative aspect-video w-full overflow-hidden rounded-2xl border border-[#122B4D] bg-[#05080e] shadow-card"
        >
          {!camera && (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <Icon name="cameraOff" className="h-8 w-8 text-white/40" />
              <p className="text-[13px] font-medium text-white/80">No camera configured</p>
              <p className="max-w-sm text-[11.5px] leading-relaxed text-white/50">
                Add a camera and point it at your go2rtc or MediaMTX gateway. RTSP is never played directly in
                the browser.
              </p>
              {manageable && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon="plus"
                  className="mt-2"
                  onClick={() => {
                    setEditing(null);
                    setFormOpen(true);
                  }}
                >
                  Add camera
                </Button>
              )}
            </div>
          )}

          {camera && playable && !ended && (
            <>
              {directTarget ? (
                <video
                  key={`direct-${camera.cameraId}`}
                  ref={videoRef}
                  className="h-full w-full object-contain"
                  playsInline
                  autoPlay
                  muted={!speakerOn}
                  onLoadedData={() => setLoading(false)}
                  onPlaying={() => setLoading(false)}
                />
              ) : camera.protocol === 'hls' ? (
                <video
                  key={camera.viewerUrl ?? camera.cameraId}
                  ref={videoRef}
                  className="h-full w-full object-contain"
                  src={camera.viewerUrl ?? undefined}
                  controls
                  playsInline
                  autoPlay
                  muted={!speakerOn}
                  preload="metadata"
                  onLoadedData={() => setLoading(false)}
                  onWaiting={() => setLoading(true)}
                  onVolumeChange={(event) => setSpeakerOn(!event.currentTarget.muted)}
                />
              ) : (
                <ScaledEmbed
                  key={iframeSrc ?? camera.cameraId}
                  src={iframeSrc}
                  title={`${camera.name} live view`}
                  iframeRef={iframeRef}
                  onLoad={() => setLoading(false)}
                />
              )}
              <span aria-hidden="true" className="scanline pointer-events-none absolute inset-0 z-[1]" />
              {loading && (
                <div className="pointer-events-none absolute inset-0 z-[2] flex flex-col items-center justify-center gap-2 bg-black/60">
                  <span className="h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                  <p className="text-[11.5px] font-medium text-white/80">Connecting to the gateway stream…</p>
                </div>
              )}
            </>
          )}

          {camera && (!playable || ended) && (
            <>
              <img
                src="/images/visitor-demo.jpg"
                alt="Demo camera still of a visitor at the entrance — not a live stream"
                className="h-full w-full object-cover"
              />
              <div className="absolute inset-0 bg-black/25" />
              <span className="absolute left-3 top-3 rounded-md bg-black/80 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-white">
                Demo preview
              </span>
              <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#05070c]/90 to-transparent px-4 py-3">
                <p className="text-[12.5px] font-semibold text-white">
                  {ended ? 'Call ended' : 'No live stream — stand-in image'}
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-white/70">
                  {ended
                    ? 'Reconnect to start a new viewing session.'
                    : 'This camera has no gateway stream provisioned, so this still is labelled demo content, not a feed.'}
                </p>
              </div>
              {ended && (
                <button
                  type="button"
                  onClick={() => {
                    setEnded(false);
                    setLoading(playable);
                  }}
                  className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-lg border border-white/15 bg-white/[0.16] px-4 py-2 text-[12.5px] font-semibold text-navy-900 shadow"
                >
                  Reconnect
                </button>
              )}
            </>
          )}

          {camera && (
            <button
              type="button"
              onClick={requestFullscreen}
              aria-label="Toggle fullscreen"
              className="absolute right-3 top-3 inline-flex h-8 w-8 items-center justify-center rounded-md bg-black/70 text-white transition hover:bg-[#05070c]"
            >
              <Icon name="expand" className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-white/[0.08] bg-[#0f1622]/70 px-3.5 py-2">
          <Telemetry
            items={[
              { label: 'gateway', value: camera?.adapter ?? '—' },
              {
                label: 'stream',
                value: camera ? `${camera.protocol}${playable ? '/live' : '/idle'}` : 'none',
                tone: playable ? 'success' : 'warning',
              },
              {
                label: 'node',
                value: device ? device.status : 'unassigned',
                tone: device ? (device.status === 'online' ? 'success' : 'danger') : 'default',
              },
              {
                label: 'audio',
                value: audioConfigured ? (micAvailable ? '2-way' : 'playback') : 'off',
                tone: audioConfigured ? 'default' : 'warning',
              },
            ]}
          />
          {camera?.viewerUrl && (
            <CopyButton value={camera.viewerUrl} label="Copy stream URL" compact />
          )}
        </div>

        {directTarget && playable && !ended && connection.state === 'error' && (
          <Alert tone="danger" className="mt-3" title="Live stream could not connect">
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1">{connection.detail}</p>
              <Button size="sm" variant="secondary" onClick={retryDirectStream}>
                Retry
              </Button>
            </div>
          </Alert>
        )}

        {directTarget && playable && !ended && connection.state === 'connected' && connection.detail && (
          <Alert tone="warning" className="mt-3" title="Microphone not accepted by the gateway">
            {connection.detail}
          </Alert>
        )}

        {directTarget && playable && !ended && connection.state === 'disconnected' && connection.detail && (
          <Alert tone="warning" className="mt-3" title="Stream disconnected">
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1">{connection.detail}</p>
              <Button size="sm" variant="secondary" onClick={retryDirectStream}>
                Reconnect
              </Button>
            </div>
          </Alert>
        )}

        <div className="mt-4 grid grid-cols-4 gap-2 glass-panel rounded-2xl px-2 py-4 sm:gap-4 sm:px-6">
          <CircleControl
            icon="mic"
            label={micOn ? 'Mic on' : 'Mic'}
            active={micOn}
            disabled={!micAvailable || micBusy}
            onClick={() => void toggleMic()}
            hint={micHint}
          />
          <CircleControl
            icon="speaker"
            label="Speaker"
            active={speakerOn}
            disabled={!audioAvailable}
            onClick={toggleSpeaker}
            hint={speakerHint}
          />
          <CircleControl
            icon="unlock"
            label="Unlock Door"
            tone="primary"
            disabled={!canUnlock || unlockBusy}
            onClick={() => void handleUnlock()}
          />
          <CircleControl
            icon="phoneEnd"
            label="End Call"
            tone="danger"
            disabled={!playable || ended}
            onClick={() => {
              setEnded(true);
              toast.info('Viewing session ended', 'The stream view was closed. The door state is unchanged.');
            }}
          />
        </div>

        {camera && playable && !ended && (
          <div className="mt-2 flex items-start gap-2 rounded-xl border border-white/10 bg-[#192234] px-3.5 py-2.5">
            <Icon
              name={micOn ? 'mic' : 'info'}
              className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${micOn ? 'text-emerald-300' : 'text-navy-400'}`}
            />
            <div className="min-w-0 flex-1">
              <p className="text-[11.5px] font-medium text-navy-700">
                {micOn && connection.state === 'connected'
                  ? 'Microphone live — transmitting to the door station'
                  : micHint}
              </p>
              {directTarget && (
                <p className="mt-0.5 text-[10.5px] text-navy-400">
                  {connection.state === 'connected'
                    ? connection.detail ?? 'WebRTC connected directly to the go2rtc gateway.'
                    : connection.state === 'connecting'
                      ? 'Opening the WebRTC session…'
                      : connection.state === 'error'
                        ? 'The direct session is not connected; see the error above.'
                        : 'The direct session is not connected.'}
                </p>
              )}
            </div>
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 px-1">
          <p className="text-[11.5px] text-navy-500">
            {camera ? (
              <span className="mono text-[11px]">
                {camera.name} · {camera.protocol.toUpperCase()} via {camera.adapter}
              </span>
            ) : (
              'No camera selected'
            )}
            {device && <span className="mono text-[11px]"> · node {device.status}</span>}
          </p>
          {!canUnlock && (
            <p className="text-[11.5px] text-navy-400">
              {device ? 'Unlock unavailable: controller offline or firmware without remote unlock.' : 'No controller assigned to this entrance.'}
            </p>
          )}
        </div>

        {outcome && (
          <div
            className={
              outcome.acknowledged
                ? 'mt-3 rounded-xl border border-emerald-300/25 bg-emerald-400/[0.12] px-4 py-3'
                : 'mt-3 rounded-xl border border-amber-300/25 bg-amber-400/[0.12] px-4 py-3'
            }
          >
            <p className={outcome.acknowledged ? 'text-[12.5px] font-semibold text-emerald-900' : 'text-[12.5px] font-semibold text-amber-900'}>
              {outcome.acknowledged ? 'Unlock acknowledged by the controller' : 'Unlock not confirmed'}
            </p>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-navy-600">
              {unlockResultLabel(outcome.command)}
              {demoMode && ' Demo simulation — the relay was not activated.'}
            </p>
          </div>
        )}

        {micError && (
          <Alert tone="warning" className="mt-3" title="Microphone blocked">
            {micError}
          </Alert>
        )}

        <p className="mt-3 text-[11px] leading-relaxed text-navy-400">
          {camera && playable && audioConfigured && !secureOrigin
            ? 'Microphone access needs HTTPS (or localhost). On a plain-HTTP address the browser blocks it, so only stream audio can play.'
            : camera && playable && audioConfigured && !micApiSupported
              ? 'This browser does not offer microphone access, so the intercom talk channel cannot start here.'
              : camera && playable && audioConfigured && !directTarget
                ? 'This gateway viewer is receive-only. Add the go2rtc API URL and stream name to the camera settings to enable two-way audio.'
                : camera && playable && audioConfigured && mixedContent
                  ? mixedContent
                  : camera && playable && !audioConfigured
                ? 'Audio is off for this camera. Turn on “This camera has audio” in its settings once the gateway stream carries sound.'
                : 'Speaker plays the stream’s audio track; Mic grants the microphone to the gateway’s WebRTC talk channel. Unlock sends an authenticated, expiring command and only reports success after the ESP32 acknowledges it.'}
        </p>

        <div className="mt-6">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold text-navy-900">Cameras</h2>
            {manageable && (
              <Button
                size="sm"
                variant="secondary"
                icon="plus"
                onClick={() => {
                  setEditing(null);
                  setFormOpen(true);
                }}
              >
                Add camera
              </Button>
            )}
          </div>

          {cameras.length === 0 ? (
            <Card className="px-5 py-8 text-center">
              <p className="text-[13px] font-medium text-navy-800">No cameras shared with your account</p>
              <p className="mx-auto mt-1 max-w-md text-[12px] leading-relaxed text-navy-500">
                Cameras appear here once an administrator adds them and grants you access. Nothing is
                streamed until a gateway URL is provisioned.
              </p>
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {cameras.map((item) => {
                const active = item.cameraId === camera?.cameraId;
                return (
                  <div
                    key={item.cameraId}
                    className={
                      active
                        ? 'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-brand-300 bg-emerald-400/10/50 px-4 py-3'
                        : 'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-white/10 bg-[#1b2536] px-4 py-3 transition hover:border-emerald-300/30'
                    }
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedId(item.cameraId);
                        setEnded(false);
                        setLoading(Boolean(item.streamConfigured));
                        setOutcome(null);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <span className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-[#1b2536] text-brand-300 ring-1 ring-white/10">
                        <Icon name="camera" className="h-4 w-4" />
                      </span>
                      <span className="flex min-w-0 flex-col">
                        <span className="block truncate text-[13px] font-semibold text-navy-900">{item.name}</span>
                        <span className="block truncate text-[11px] text-navy-400">
                          {item.streamConfigured ? `Stream provisioned · ${relativeTime(item.createdAt)}` : 'No gateway stream'}
                        </span>
                      </span>
                    </button>
                    <StatusPill status={item.status} />
                    {manageable && (
                      <div className="flex items-center">
                        <IconButton
                          icon="edit"
                          label={`Edit ${item.name}`}
                          onClick={() => {
                            setEditing(item);
                            setFormOpen(true);
                          }}
                        />
                        <IconButton
                          icon="trash"
                          label={`Remove ${item.name}`}
                          onClick={() => setDeleting(item)}
                          className="text-coral-300 hover:bg-coral-500/15"
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {demoMode && (
          <Alert tone="warning" className="mt-4" title="Demo cameras">
            None of these cameras has a stream provisioned, so the still image above is clearly labelled demo
            content. Add a gateway viewer URL in a live deployment to receive real video.
          </Alert>
        )}
      </div>

      

      <CameraForm
        open={formOpen}
        camera={editing}
        onClose={() => setFormOpen(false)}
        onSaved={() => setFormOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        title="Remove camera?"
        description={`${deleting?.name ?? ''} will be removed from the configuration. The physical camera is untouched.`}
        confirmLabel="Remove camera"
        busy={deleteBusy}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}

/**
 * Gateway viewer pages (go2rtc, MediaMTX, camera web UIs) lay their player out
 * for a desktop viewport. At card size an embedded page shows only the top-left
 * corner of the camera frame, and an enlarged iframe can push part of the page
 * outside its box. Render the page at a fixed 1080p viewport and scale the whole
 * page to fit the player: the complete, uncropped frame stays visible in the
 * normal view and in the enlarged (fullscreen) view, with no scrollbars.
 */
const EMBED_VIEWPORT = { width: 1920, height: 1080 };

function ScaledEmbed({
  src,
  title,
  iframeRef,
  onLoad,
}: {
  src?: string;
  title: string;
  iframeRef: { current: HTMLIFrameElement | null };
  onLoad: () => void;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const node = boxRef.current;
    if (!node) return;
    const update = () => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      if (width <= 0 || height <= 0) return;
      setBox((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Contain-fit: a 16:9 player fills exactly, a taller or wider box (enlarged
  // view) letterboxes the page instead of cropping it.
  const scale =
    box.width > 0 && box.height > 0
      ? Math.min(box.width / EMBED_VIEWPORT.width, box.height / EMBED_VIEWPORT.height)
      : 0;
  const offsetX = (box.width - EMBED_VIEWPORT.width * scale) / 2;
  const offsetY = (box.height - EMBED_VIEWPORT.height * scale) / 2;

  return (
    <div ref={boxRef} className="absolute inset-0 overflow-hidden bg-black">
      <iframe
        ref={iframeRef}
        src={src}
        title={title}
        scrolling="no"
        allow="autoplay; fullscreen; picture-in-picture; microphone"
        referrerPolicy="no-referrer"
        onLoad={onLoad}
        style={{
          display: 'block',
          width: EMBED_VIEWPORT.width,
          height: EMBED_VIEWPORT.height,
          border: 0,
          overflow: 'hidden',
          background: '#000',
          transform: `translate(${offsetX}px, ${offsetY}px) scale(${scale})`,
          transformOrigin: 'top left',
        }}
      />
    </div>
  );
}

function CircleControl({
  icon,
  label,
  onClick,
  disabled,
  active,
  tone = 'neutral',
  hint,
}: {
  icon: 'mic' | 'speaker' | 'unlock' | 'phoneEnd';
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  tone?: 'neutral' | 'primary' | 'danger';
  hint?: string;
}) {
  const tones = {
    neutral: 'bg-[#192234] text-navy-700',
    primary: 'bg-brand-600 text-white shadow-nav hover:bg-brand-700',
    danger: 'bg-coral-500/15 text-coral-300 hover:bg-coral-500/25',
  };
  return (
    <div className="flex flex-col items-center gap-1.5">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        aria-pressed={active}
        title={hint ?? label}
        className={`inline-flex h-12 w-12 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 sm:h-14 sm:w-14 ${
          active ? 'bg-brand-600 text-white shadow-nav ring-2 ring-brand-300' : tones[tone]
        }`}
      >
        <Icon name={icon} className="h-5 w-5 sm:h-[22px] sm:w-[22px]" />
      </button>
      <span className="text-[10.5px] font-medium text-navy-500 sm:text-[11.5px]">{label}</span>
    </div>
  );
}

function CameraForm({
  open,
  camera,
  onClose,
  onSaved,
}: {
  open: boolean;
  camera: CameraConfig | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const data = useData();
  const toast = useToast();
  const [draft, setDraft] = useState<CameraConfig>(() => blankCamera());
  const [initialised, setInitialised] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const key = `${open}-${camera?.cameraId ?? 'new'}`;
  if (open && initialised !== key) {
    setInitialised(key);
    setDraft(camera ? { ...camera } : blankCamera());
    setError(null);
  }

  const save = async () => {
    setError(null);
    if (!draft.name.trim()) {
      setError('Give the camera a name.');
      return;
    }
    if (!draft.entranceId) {
      setError('Assign the camera to an entrance.');
      return;
    }
    setBusy(true);
    try {
      const webrtcUrl = draft.webrtcUrl?.trim() || null;
      const webrtcSrc = draft.webrtcSrc?.trim() || null;
      const streamConfigured = Boolean(draft.viewerUrl?.trim() || (webrtcUrl && webrtcSrc));
      await data.saveCamera({
        ...draft,
        name: draft.name.trim(),
        viewerUrl: draft.viewerUrl?.trim() || null,
        webrtcUrl,
        webrtcSrc,
        streamConfigured,
        status: streamConfigured ? 'unknown' : 'unconfigured',
        isDemo: false,
        createdAt: draft.createdAt || new Date().toISOString(),
      });
      toast.success(
        camera ? 'Camera updated' : 'Camera added',
        streamConfigured ? 'Awaiting gateway health confirmation.' : 'No stream configured yet.',
      );
      onSaved();
    } catch (err) {
      toast.error('Could not save camera', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={camera ? 'Edit camera' : 'Add camera'}
      description="Connection details are stored server-side by the gateway. Do not paste RTSP credentials here."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void save()} loading={busy}>
            {camera ? 'Save changes' : 'Add camera'}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Camera name" htmlFor="cam-name" className="sm:col-span-2">
          <Input
            id="cam-name"
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            placeholder="Main gate camera"
          />
        </Field>
        <Field label="Entrance" htmlFor="cam-entrance">
          <Select
            id="cam-entrance"
            value={draft.entranceId}
            onChange={(event) => setDraft({ ...draft, entranceId: event.target.value })}
          >
            <option value="">Select an entrance…</option>
            {data.entrances.map((entrance) => (
              <option key={entrance.entranceId} value={entrance.entranceId}>
                {entrance.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Gateway adapter" htmlFor="cam-adapter">
          <Select
            id="cam-adapter"
            value={draft.adapter}
            onChange={(event) => setDraft({ ...draft, adapter: event.target.value })}
          >
            {ADAPTERS.map((adapter) => (
              <option key={adapter} value={adapter}>
                {adapter}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Protocol" htmlFor="cam-protocol">
          <Select
            id="cam-protocol"
            value={draft.protocol}
            onChange={(event) => setDraft({ ...draft, protocol: event.target.value as CameraProtocol })}
          >
            {PROTOCOLS.map((protocol) => (
              <option key={protocol.value} value={protocol.value}>
                {protocol.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Gateway viewer URL"
          htmlFor="cam-url"
          hint="Public go2rtc / MediaMTX viewer page. Never an RTSP URL with credentials."
          optional
        >
          <Input
            id="cam-url"
            value={draft.viewerUrl ?? ''}
            onChange={(event) => setDraft({ ...draft, viewerUrl: event.target.value })}
            placeholder="https://gateway.example.com/stream.html?src=gate"
            inputMode="url"
          />
        </Field>
        <Field
          label="go2rtc API URL"
          htmlFor="cam-webrtc-url"
          hint="Base URL of the go2rtc API, used for the in-app two-way audio session."
          optional
        >
          <Input
            id="cam-webrtc-url"
            value={draft.webrtcUrl ?? ''}
            onChange={(event) => setDraft({ ...draft, webrtcUrl: event.target.value })}
            placeholder="http://192.168.1.20:1984"
            inputMode="url"
          />
        </Field>
        <Field
          label="go2rtc stream name"
          htmlFor="cam-webrtc-src"
          hint="The stream name from the gateway, for example the src value in its viewer URL."
          optional
        >
          <Input
            id="cam-webrtc-src"
            value={draft.webrtcSrc ?? ''}
            onChange={(event) => setDraft({ ...draft, webrtcSrc: event.target.value })}
            placeholder="main_gate"
          />
        </Field>
        <div className="rounded-xl border border-white/10 bg-navy-50/60 p-3.5 sm:col-span-2">
          <Toggle
            checked={draft.audioEnabled}
            onChange={(next) => setDraft({ ...draft, audioEnabled: next })}
            label="This camera has audio"
            description="Two-way audio is only available when the gateway and camera support it. Enabling this does not add audio."
          />
          <p className="mt-2 text-[11px] leading-relaxed text-navy-400">
            For two-way talk, enter the go2rtc API URL and stream name above. A go2rtc
            <span className="font-medium"> stream.html</span> or <span className="font-medium">webrtc.html</span>{' '}
            viewer URL with <span className="font-medium">?src=</span> is also detected automatically.
            A plain camera snapshot or MJPEG URL has no return audio channel.
          </p>
        </div>
        {error && (
          <div className="sm:col-span-2">
            <Alert tone="danger">{error}</Alert>
          </div>
        )}
        <p className="text-[11.5px] leading-relaxed text-navy-400 sm:col-span-2">
          Camera status is verified by the gateway health check, not by this form. A saved stream stays
          “unknown” until the gateway confirms it.
        </p>
      </div>
    </Modal>
  );
}

/**
 * Builds the fallback embed URL. MediaMTX accepts `muted`/`autoplay`/
 * `playsInline` query params, so its incoming audio can start unmuted. Other
 * gateway pages are embedded untouched; go2rtc viewers are used only when no
 * direct API target is available because the direct session owns the mic.
 */
function buildViewerUrl(camera: CameraConfig | undefined): string | undefined {
  const raw = camera?.viewerUrl?.trim();
  if (!raw || !camera) return raw ?? undefined;
  let url: URL;
  try {
    url = new URL(raw, window.location.origin);
  } catch {
    return raw;
  }
  if (camera.adapter === 'mediamtx' && camera.audioEnabled) {
    url.searchParams.set('muted', 'false');
    url.searchParams.set('autoplay', 'true');
    url.searchParams.set('playsInline', 'true');
    return url.toString();
  }
  return raw;
}

function blankCamera(): CameraConfig {
  return {
    cameraId: createId('cam'),
    name: '',
    entranceId: '',
    floorId: '',
    protocol: 'rtsp',
    status: 'unconfigured',
    streamConfigured: false,
    viewerUrl: null,
    webrtcUrl: null,
    webrtcSrc: null,
    audioEnabled: false,
    adapter: 'go2rtc',
    isDemo: false,
    createdAt: new Date().toISOString(),
  };
}
