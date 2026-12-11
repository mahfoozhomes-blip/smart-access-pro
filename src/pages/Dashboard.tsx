import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icon';
import {
  Alert,
  Badge,
  Button,
  Card,
  CopyButton,
  IconTile,
  StatusPill,
  Telemetry,
  useToast,
} from '../components/ui';
import { formatDate, formatDateTime, formatTime, relativeTime } from '../lib/format';
import { Go2rtcSession, resolveGo2rtcTarget, type Go2rtcTarget } from '../lib/go2rtc';
import { authorizeUnlock, canAccessEntrance, ROLE_SHORT } from '../lib/permissions';
import { visibleCameras, visibleDevices, visibleEvents } from '../lib/scope';
import type { AppUser, CameraConfig, Device } from '../lib/types';
import { unlockResultLabel } from '../lib/unlock';
import { warmUnlockFunction, type UnlockOutcome } from '../services/unlockService';
import { useAuth, useData } from '../state/AppProvider';

export function Dashboard() {
  const { user } = useAuth();
  if (!user) return null;
  if (user.role === 'tenant') return <TenantView user={user} />;
  if (user.role === 'guest') return <GuestHome user={user} />;
  return <AdminOverview user={user} />;
}

/* ------------------------------------------------------------------ admin */

function AdminOverview({ user }: { user: AppUser }) {
  const { demoMode, mode } = useAuth();
  const data = useData();
  const toast = useToast();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'sending' | 'queued'>('idle');
  const [outcome, setOutcome] = useState<UnlockOutcome | null>(null);
  // Tap feedback is optimistic: the card switches to Unlocking on press and to
  // Unlocked as soon as the command is queued. The real controller state still
  // wins afterwards, and a failure or denial reverts this immediately.
  const [optimistic, setOptimistic] = useState<'idle' | 'unlocking' | 'unlocked'>('idle');
  const optimisticTimer = useRef<number | null>(null);
  const [partyBusy, setPartyBusy] = useState(false);

  const entrances = data.entrances.filter((entrance) => canAccessEntrance(user, entrance.entranceId));
  const devices = visibleDevices(user, data.devices);
  const cameras = visibleCameras(user, data.cameras, data.tenant);
  const events = visibleEvents(user, data.accessEvents);

  const device: Device | undefined =
    devices.find((item) => item.entranceId === entrances[0]?.entranceId) ?? devices[0];
  const entrance = data.entrances.find((item) => item.entranceId === device?.entranceId) ?? entrances[0];
  const camera: CameraConfig | undefined =
    cameras.find((item) => item.entranceId === entrance?.entranceId) ?? cameras[0];
  const lastEvent = events[0];

  // Start the unlock function before it is needed, so the tap does not wait for
  // a cold isolate to boot.
  useEffect(() => {
    if (mode === 'supabase' && device) warmUnlockFunction();
  }, [mode, device]);

  useEffect(
    () => () => {
      if (optimisticTimer.current !== null) window.clearTimeout(optimisticTimer.current);
    },
    [],
  );

  // Holds the optimistic "Unlocked" label for the configured release time,
  // then falls back to the controller's reported state instead of pretending
  // the relay is still open.
  const showOptimisticUnlock = (durationMs: number) => {
    if (optimisticTimer.current !== null) window.clearTimeout(optimisticTimer.current);
    setOptimistic('unlocked');
    optimisticTimer.current = window.setTimeout(
      () => setOptimistic('idle'),
      Math.min(Math.max(durationMs, 500), 20_000) + 1_200,
    );
  };

  const gate = authorizeUnlock(user, device);
  const doorState = device
    ? device.status === 'online'
      ? device.lastReportedLockState === 'unlocked'
        ? 'Unlocked'
        : 'Locked'
      : 'Unknown'
    : 'No device';
  const deviceState = device ? (device.status === 'online' ? 'Online' : device.status === 'unknown' ? 'Unknown' : 'Offline') : 'None';

  const handleUnlock = async () => {
    if (!device) return;
    // Show the press result immediately: the card and the button react on tap
    // instead of after the first network round trip or the ACK poll.
    setBusy(true);
    setPhase('sending');
    setOutcome(null);
    setOptimistic('unlocking');
    if (optimisticTimer.current !== null) {
      window.clearTimeout(optimisticTimer.current);
      optimisticTimer.current = null;
    }
    try {
      const result = await data.requestUnlock(device.deviceId, () => {
        setPhase('queued');
        // The command is queued, so the controller will drive the relay on its
        // next poll. Reflect that now; the acknowledgement only confirms it.
        showOptimisticUnlock(device.unlockDurationMs);
      });
      setOutcome(result);
      if (result.acknowledged) {
        toast.success(
          'Controller acknowledged the unlock',
          demoMode ? 'Demo simulation — no relay was activated.' : 'The firmware releases the lock for its configured duration.',
        );
      } else {
        toast.error('Unlock not confirmed', unlockResultLabel(result.command));
      }
    } catch (err) {
      // Denied or failed requests must not keep showing an open door.
      setOptimistic('idle');
      toast.error('Unlock failed', err instanceof Error ? err.message : 'The command could not be sent.');
    } finally {
      setBusy(false);
      setPhase('idle');
    }
  };

  const partyOn = device?.partyMode === true;

  const handlePartyToggle = async () => {
    if (!device || partyBusy) return;
    setPartyBusy(true);
    try {
      await data.setPartyMode(device.deviceId, !partyOn);
      toast.success(
        !partyOn ? 'Party Mode is on' : 'Party Mode is off',
        !partyOn
          ? 'The door stays unlocked until you turn Party Mode off.'
          : 'The lock is engaged and the normal auto-relock timer is back.',
      );
    } catch (err) {
      toast.error('Could not change Party Mode', err instanceof Error ? err.message : undefined);
    } finally {
      setPartyBusy(false);
    }
  };

  const doorLabel =
    optimistic === 'unlocked' ? 'Unlocked' : optimistic === 'unlocking' ? 'Unlocking…' : doorState;
  const doorHint =
    optimistic === 'unlocked'
      ? 'timed release in progress'
      : optimistic === 'unlocking'
        ? 'request on its way'
        : busy
          ? 'waiting for controller'
          : device
            ? 'controller report'
            : 'no controller';

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight text-navy-900 sm:text-[26px]">
            Welcome, <span className="text-luxe">{user.displayName.split(' ')[0]}</span>{' '}
            <span aria-hidden="true">👋</span>
          </h1>
          <p className="mt-1 text-[13px] text-navy-500">
            {entrance ? `${entrance.name} – ${entrance.floorName}` : 'No entrance assigned to your account'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone="brand">{ROLE_SHORT[user.role]}</Badge>
          {demoMode && <Badge tone="demo">Demo</Badge>}
        </div>
      </div>

      {/* Instrument strip: the same facts the cards show, in console density. */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-x-5 gap-y-2 rounded-2xl border border-white/[0.08] bg-[#0f1622]/70 px-4 py-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
        <Telemetry
          items={[
            { label: 'node', value: device?.deviceId ?? 'unprovisioned' },
            {
              label: 'link',
              value: deviceState,
              tone: device?.status === 'online' ? 'success' : device ? 'danger' : 'default',
            },
            { label: 'fw', value: device?.firmwareVersion ?? '—' },
            { label: 'heartbeat', value: device?.lastSeen ? relativeTime(device.lastSeen) : 'never' },
            { label: 'relay', value: device ? `${(device.unlockDurationMs / 1000).toFixed(1)}s` : '—' },
            {
              label: 'stream',
              value: camera?.streamConfigured ? `${camera.adapter}/${camera.protocol}` : 'unprovisioned',
              tone: camera?.streamConfigured ? 'default' : 'warning',
            },
          ]}
        />
        {device && <CopyButton value={device.deviceId} label="Copy node ID" compact />}
      </div>

      {data.error && (
        <Alert tone="danger" className="mt-4" title="Data could not be loaded">
          {data.error}
        </Alert>
      )}

      <div className="stagger mt-5 grid grid-cols-2 gap-3 xl:grid-cols-4">
        <SummaryCard
          icon="lock"
          tone="green"
          label="Door Status"
          value={doorLabel}
          hint={doorHint}
        />
        <SummaryCard
          icon="wifi"
          tone="brand"
          label="Device"
          value={deviceState}
          hint={
            !device
              ? 'not provisioned'
              : device.status === 'online'
                ? `live · ${device.firmwareVersion}`
                : device.lastSeen
                  ? `last seen ${relativeTime(device.lastSeen)}`
                  : 'never connected'
          }
        />
        <SummaryCard
          icon="users"
          tone="violet"
          label="Users"
          value={String(data.users.length)}
          hint={`${data.tenants.filter((tenant) => tenant.status === 'active').length} active tenant${data.tenants.filter((tenant) => tenant.status === 'active').length === 1 ? '' : 's'}`}
        />
        <SummaryCard
          icon="clock"
          tone="green"
          label="Last Access"
          value={lastEvent ? compactAgo(lastEvent.timestamp) : 'No events'}
          hint={
            lastEvent ? (
              <>
                {lastEvent.entranceName} · <span className="mono">{formatTime(lastEvent.timestamp)}</span>
              </>
            ) : (
              'nothing recorded yet'
            )
          }
        />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">
        <Card className="overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-5 pt-4">
            <h2 className="text-[15px] font-semibold text-navy-900">Live Camera Feed</h2>
            <LiveBadge camera={camera} />
          </div>
          <div className="p-4 pt-3">
            <CameraPreview camera={camera} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 pb-4">
            <p className="min-w-0 flex-1 truncate text-[11.5px] text-navy-400">
              {camera ? camera.name : 'No camera configured'}
              {camera && !camera.streamConfigured ? ' · no gateway stream provisioned' : ''}
            </p>
            <Link
              to="/cameras"
              className="inline-flex items-center gap-1 text-[12px] font-semibold text-brand-300 hover:text-brand-300"
            >
              Open live view <Icon name="chevronRight" className="h-3.5 w-3.5" />
            </Link>
          </div>
        </Card>

        <Card className="flex flex-col p-5">
          <h2 className="text-[15px] font-semibold text-navy-900">Quick Actions</h2>
          <div className="mt-3 space-y-2.5">
            <Button
              size="lg"
              fullWidth
              icon="unlock"
              loading={busy}
              disabled={!gate.allowed && !busy}
              onClick={() => void handleUnlock()}
              className="!h-12 justify-start rounded-xl px-4 text-[13.5px]"
            >
              {optimistic === 'unlocked'
                ? 'Unlocked — releasing…'
                : busy
                  ? phase === 'queued'
                    ? 'Confirming at controller…'
                    : 'Sending unlock…'
                  : 'Unlock Door'}
            </Button>
            <PartyModeToggle
              checked={partyOn}
              busy={partyBusy}
              disabled={!device || !gate.allowed}
              onChange={() => void handlePartyToggle()}
            />
            <button
              type="button"
              onClick={() => navigate('/invitations')}
              className="flex h-12 w-full items-center gap-3 rounded-lg border border-white/10 bg-[#0f1622] px-4 text-[13.5px] font-medium text-navy-800 transition hover:border-emerald-300/30 hover:bg-emerald-400/10/40"
            >
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-emerald-400/15 text-emerald-300">
                <Icon name="whatsapp" className="h-4 w-4" />
              </span>
              Share Key (WhatsApp)
            </button>
            <button
              type="button"
              onClick={() => navigate('/events')}
              className="flex h-12 w-full items-center gap-3 rounded-lg border border-white/10 bg-[#0f1622] px-4 text-[13.5px] font-medium text-navy-800 transition hover:border-emerald-300/30 hover:bg-emerald-400/10/40"
            >
              <Icon name="clock" className="h-5 w-5 text-navy-500" />
              View History
            </button>
          </div>

          {!gate.allowed && gate.message && (
            <p className="mt-3 rounded-lg bg-navy-50 px-3 py-2 text-[11.5px] leading-relaxed text-navy-500">
              {gate.message}
            </p>
          )}

          <p className="mt-auto pt-4 text-[11px] leading-relaxed text-navy-400">
            Unlock requests expire in 20 seconds and are only confirmed after controller acknowledgement.
          </p>

          {outcome && (
            <div
              className={
                outcome.acknowledged
                  ? 'animate-confirm-pop mt-3 rounded-lg border border-emerald-300/25 bg-emerald-400/[0.12] px-3 py-2.5'
                  : 'animate-confirm-pop mt-3 rounded-lg border border-amber-300/25 bg-amber-400/[0.12] px-3 py-2.5'
              }
            >
              <p
                className={
                  outcome.acknowledged
                    ? 'text-[12px] font-semibold text-emerald-900'
                    : 'text-[12px] font-semibold text-amber-900'
                }
              >
                {outcome.acknowledged ? 'Unlock acknowledged by the controller' : 'Unlock not confirmed'}
              </p>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-navy-600">
                {unlockResultLabel(outcome.command)}
                {demoMode && ' Demo simulation — no physical relay was activated.'}
              </p>
            </div>
          )}
        </Card>
      </div>

      <p className="mt-3 text-[11.5px] leading-relaxed text-navy-400">
        Door status is the controller's last reported relay state. No door-position sensor is fitted, so entry
        and exit are not inferred. Remote unlock is acknowledged by the ESP32 and self-releases after{' '}
        {device ? `${(device.unlockDurationMs / 1000).toFixed(0)} seconds` : 'the firmware-defined duration'}.
      </p>

      
    </div>
  );
}

// Full-width Party Mode switch that sits directly under Unlock Door. The ON
// state carries the animated festive background; OFF stays a quiet dark row.
function PartyModeToggle({
  checked,
  busy,
  disabled,
  onChange,
}: {
  checked: boolean;
  busy?: boolean;
  disabled?: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label="Party Mode: hold the door unlocked"
      disabled={disabled || busy}
      onClick={onChange}
      className={[
        'party-toggle relative flex h-12 w-full items-center gap-3 overflow-hidden rounded-xl border px-4 text-left text-[13.5px] font-semibold transition-colors duration-300 disabled:cursor-not-allowed disabled:opacity-60',
        checked
          ? 'party-toggle-on border-fuchsia-200/60 text-white'
          : 'border-white/10 bg-[#0f1622] text-navy-800 hover:border-fuchsia-300/30',
      ].join(' ')}
    >
      {checked && (
        <span aria-hidden="true" className="party-art pointer-events-none absolute inset-0">
          <span className="party-balloon party-balloon-1" />
          <span className="party-balloon party-balloon-2" />
          <span className="party-balloon party-balloon-3" />
          <span className="party-spark party-spark-1" />
          <span className="party-spark party-spark-2" />
          <span className="party-spark party-spark-3" />
          <span className="party-spark party-spark-4" />
        </span>
      )}
      <span className="relative z-[1] flex min-w-0 flex-1 items-center gap-2">
        <span
          className={[
            'inline-flex h-6 w-6 items-center justify-center rounded-full transition-colors duration-300',
            checked ? 'bg-white/20 text-white' : 'bg-white/10 text-navy-500',
          ].join(' ')}
        >
          <Icon name="activity" className="h-4 w-4" />
        </span>
        <span className="truncate">Party Mode</span>
        <span
          className={[
            'mono rounded-full px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.14em] transition-colors duration-300',
            checked
              ? 'bg-white/25 text-white'
              : 'bg-white/[0.06] text-navy-500',
          ].join(' ')}
        >
          {busy ? '…' : checked ? 'On' : 'Off'}
        </span>
      </span>
      <span
        aria-hidden="true"
        className={[
          'relative z-[1] inline-flex h-[22px] w-[42px] shrink-0 items-center rounded-full border px-0.5 transition-colors duration-300',
          checked
            ? 'border-white/40 bg-white/30'
            : 'border-white/10 bg-black/40',
        ].join(' ')}
      >
        <span
          className={[
            'h-[17px] w-[17px] rounded-full bg-white shadow-[0_2px_6px_rgba(0,0,0,0.45)] transition-transform duration-300 ease-spring',
            checked ? 'translate-x-[19px]' : 'translate-x-0',
          ].join(' ')}
        />
      </span>
    </button>
  );
}

/** Compact "2 mins ago" label used by the summary cards. */
function compactAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return 'Unknown';
  const minutes = Math.round(diff / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  return formatDate(iso);
}

function SummaryCard({
  icon,
  tone,
  label,
  value,
  hint,
}: {
  icon: IconName;
  tone: 'green' | 'brand' | 'violet' | 'amber';
  label: string;
  value: string;
  hint: ReactNode;
}) {
  return (
    <div className="card flex flex-col items-start gap-2 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-3">
      <IconTile icon={icon} tone={tone} size="sm" className="sm:h-11 sm:w-11" />
      <div className="min-w-0">
        <p className="truncate text-[11.5px] font-medium text-navy-500 sm:text-[12px]">{label}</p>
        <p className="tnum truncate text-[15px] font-semibold leading-tight text-navy-900 sm:text-[16px]">
          {value}
        </p>
        <p className="hidden truncate text-[10.5px] text-navy-400 sm:block">{hint}</p>
      </div>
    </div>
  );
}

function LiveBadge({ camera }: { camera?: CameraConfig }) {
  if (camera && camera.streamConfigured) {
    return (
      <span className="mono inline-flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-1 text-[9.5px] font-bold uppercase tracking-[0.14em] text-emerald-200 shadow-[0_0_18px_-8px_rgba(52,211,153,0.9)]">
        <span className="relative inline-flex h-1.5 w-1.5 items-center justify-center">
          <span
            aria-hidden="true"
            className="absolute inline-flex h-1.5 w-1.5 animate-dot-ping rounded-full bg-emerald-400"
          />
          <span aria-hidden="true" className="relative h-1.5 w-1.5 rounded-full bg-emerald-300" />
        </span>
        Live
      </span>
    );
  }
  return <Badge tone="demo">Demo preview</Badge>;
}

/**
 * A muted, read-only go2rtc preview rendered into a native <video>. The gateway
 * viewer page sizes its own video, which crops the frame inside a small card;
 * the direct session letterboxes it with `object-contain` exactly like the
 * enlarged live view.
 */
function DirectPreview({ target }: { target: Go2rtcTarget }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const session = new Go2rtcSession(target, video, null, () => undefined);
    session.setMuted(true);
    session.connect();
    return () => session.close();
  }, [target.apiUrl, target.src]);

  return (
    <video
      ref={videoRef}
      className="h-full w-full object-contain"
      playsInline
      autoPlay
      muted
    />
  );
}

/**
 * Gateway viewer pages (go2rtc, MediaMTX, camera web UIs) lay their player out
 * for a desktop viewport, so embedding one in a card-sized iframe shows only
 * the top-left corner of the camera frame. Give the page a full 1080p viewport
 * and scale the whole thing down into the card: the complete, uncropped frame
 * stays visible instead of being clipped.
 */
const EMBED_VIEWPORT = { width: 1920, height: 1080 };

function ScaledEmbed({ src, title }: { src?: string; title: string }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0);

  useLayoutEffect(() => {
    const node = frameRef.current;
    if (!node) return;
    const update = () => {
      const width = node.clientWidth;
      if (width > 0) setScale(width / EMBED_VIEWPORT.width);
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

  return (
    <div ref={frameRef} className="absolute inset-0 overflow-hidden bg-black">
      <iframe
        src={src}
        title={title}
        scrolling="no"
        allow="autoplay; fullscreen; picture-in-picture"
        referrerPolicy="no-referrer"
        style={{
          display: 'block',
          width: EMBED_VIEWPORT.width,
          height: EMBED_VIEWPORT.height,
          border: 0,
          overflow: 'hidden',
          background: '#000',
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
        }}
      />
    </div>
  );
}

export function CameraPreview({ camera }: { camera?: CameraConfig }) {
  const playable = Boolean(camera?.streamConfigured && camera.viewerUrl);
  const directTarget = camera ? resolveGo2rtcTarget(camera) : null;

  if (camera && playable) {
    return (
      <div className="camera-frame hud scanline relative aspect-video w-full overflow-hidden rounded-xl bg-[#05070c]">
        {directTarget ? (
          <DirectPreview
            key={`${directTarget.apiUrl}|${directTarget.src}`}
            target={directTarget}
          />
        ) : camera.protocol === 'hls' ? (
          <video
            key={camera.viewerUrl ?? camera.cameraId}
            className="h-full w-full object-contain"
            src={camera.viewerUrl ?? undefined}
            controls
            muted
            playsInline
            preload="metadata"
          />
        ) : (
          <ScaledEmbed
            key={camera.viewerUrl ?? camera.cameraId}
            src={camera.viewerUrl ?? undefined}
            title={`${camera.name} live view`}
          />
        )}
        <span className="mono absolute bottom-2 right-2 z-[3] rounded bg-black/70 px-1.5 py-0.5 text-[9.5px] font-medium uppercase tracking-[0.12em] text-white/85">
          {camera.protocol} · {camera.adapter}
        </span>
      </div>
    );
  }

  return (
    <Link
      to="/cameras"
      className="hud group relative block aspect-[2/1] w-full overflow-hidden rounded-xl bg-[#05070c]"
      aria-label="Open live camera"
    >
      <img
        src="/images/lobby-demo.jpg"
        alt="Demo preview of the main entrance lobby — no camera stream is connected"
        className="h-full w-full object-cover opacity-90 transition group-hover:opacity-100"
      />
      <span className="absolute left-3 top-3 rounded-md bg-black/75 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-white">
        Demo preview
      </span>
      <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#05070c]/85 to-transparent px-3 py-2.5 text-[11px] font-medium text-white/90">
        {camera
          ? `${camera.name} — no gateway stream configured, so this is a stand-in image`
          : 'No camera configured — stand-in image, not a live feed'}
      </span>
    </Link>
  );
}

/* ----------------------------------------------------------------- tenant */

function TenantView({ user }: { user: AppUser }) {
  const { tenant, toggleRemoteUnlock, demoMode } = useAuth();
  const data = useData();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const entrance = data.entrances.find(
    (item) => item.entranceId === (tenant?.entranceId ?? user.entranceIds[0]),
  );
  const validUntil = tenant?.validUntil;
  const valid =
    tenant?.status === 'active' && validUntil ? new Date(validUntil).getTime() > Date.now() : false;

  const handleToggle = async (next: boolean) => {
    setBusy(true);
    try {
      await toggleRemoteUnlock(next);
      toast.success(
        next ? 'Access enabled' : 'Access disabled',
        'This only changes your permission to request access — the lock is never held open.',
      );
    } catch (err) {
      toast.error('Could not update access', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-[440px]">
      <div className="card overflow-hidden">
        <div className="relative flex h-14 items-center justify-center border-b border-white/[0.07] px-3">
          <button
            type="button"
            onClick={() => setMenuOpen((value) => !value)}
            aria-label="Open tenant menu"
            aria-expanded={menuOpen}
            className="absolute left-2 inline-flex h-9 w-9 items-center justify-center rounded-lg text-navy-700 hover:bg-navy-50"
          >
            <Icon name="menu" className="h-5 w-5" />
          </button>
          <p className="text-[12.5px] font-semibold text-navy-800">Tenant View (Simple ON/OFF)</p>
          <Link
            to="/"
            aria-label="Home"
            className="absolute right-2 inline-flex h-9 w-9 items-center justify-center rounded-lg text-brand-300 hover:bg-emerald-400/10"
          >
            <Icon name="home" className="h-5 w-5" />
          </Link>

          {menuOpen && (
            <div className="glass-panel absolute left-2 top-12 z-10 w-44 animate-pop-in overflow-hidden py-1">
              {[
                { to: '/', label: 'Home', icon: 'home' as const },
                { to: '/cameras', label: 'Camera', icon: 'camera' as const },
                { to: '/events', label: 'History', icon: 'clock' as const },
                { to: '/settings', label: 'Profile', icon: 'user' as const },
              ].map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  onClick={() => setMenuOpen(false)}
                  className="flex items-center gap-2.5 px-3 py-2 text-[12.5px] font-medium text-navy-700 hover:bg-navy-50"
                >
                  <Icon name={item.icon} className="h-4 w-4 text-navy-400" />
                  {item.label}
                </Link>
              ))}
            </div>
          )}
        </div>

        <div className="px-6 pb-2 pt-9 text-center">
          <span className="relative mx-auto inline-flex h-[76px] w-[76px] items-center justify-center rounded-full border border-emerald-300/25 bg-emerald-400/[0.12] text-emerald-300 shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_18px_40px_-20px_rgba(16,185,129,0.85)]">
            <span aria-hidden="true" className="absolute inset-0 animate-pulse-ring rounded-full" />
            <Icon name="lock" className="h-9 w-9" strokeWidth={1.9} />
          </span>
          <p className="mt-4 text-[14px] font-semibold text-navy-800">Door Access</p>

          <BigToggle
            checked={user.remoteUnlockEnabled}
            disabled={busy || !valid}
            busy={busy}
            onChange={(next) => void handleToggle(next)}
            label="Allow remote door access"
          />

          {valid ? (
            <p className="mt-3 inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-emerald-300">
              <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-teal-600 text-white">
                <Icon name="check" className="h-2.5 w-2.5" strokeWidth={3} />
              </span>
              Access Active
            </p>
          ) : (
            <p className="mt-3 inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-coral-300">
              <Icon name="alert" className="h-3.5 w-3.5" />
              Access Disabled
            </p>
          )}
          <p className="mt-1.5 text-[11.5px] text-navy-400">
            Valid Until: {validUntil ? formatDate(validUntil) : '—'}
          </p>

          <p className="mt-4 rounded-lg bg-navy-50 px-3 py-2 text-[11px] leading-relaxed text-navy-500">
            {entrance?.name ?? 'Entrance'} · {entrance?.floorName ?? '—'}
            <br />
            This switch only allows you to request remote access. It never holds the relay on.
          </p>

          {demoMode && (
            <p className="mt-2 text-[10.5px] uppercase tracking-wide text-amber-300">Demo account</p>
          )}
        </div>

                  <div className="mt-8 grid grid-cols-4 border-t border-white/[0.07] bg-white/[0.02]">
          {[
            { to: '/', label: 'Home', icon: 'home' as const },
            { to: '/cameras', label: 'Camera', icon: 'camera' as const },
            { to: '/events', label: 'History', icon: 'clock' as const },
            { to: '/settings', label: 'Profile', icon: 'user' as const },
          ].map((item, index) => (
            <Link
              key={item.label}
              to={item.to}
              className={
                index === 0
                  ? 'flex flex-col items-center gap-1 py-3 text-emerald-200'
                  : 'flex flex-col items-center gap-1 py-3 text-navy-400 transition hover:text-navy-700'
              }
            >
              <Icon name={item.icon} className="h-[18px] w-[18px]" />
              <span className="text-[10.5px] font-medium">{item.label}</span>
            </Link>
          ))}
        </div>
      </div>

      <div className="card mt-4 p-4">
        <p className="text-[12.5px] font-semibold text-navy-800">Need to open the door now?</p>
        <p className="mt-1 text-[11.5px] leading-relaxed text-navy-500">
          A remote unlock is authorised per request, expires in 20 seconds and is only confirmed after the
          controller acknowledges it.
        </p>
        <Link to="/remote-access" className="mt-3 block">
          <Button variant="secondary" icon="unlock" fullWidth disabled={!valid}>
            Request remote unlock
          </Button>
        </Link>
      </div>
    </div>
  );
}

export function BigToggle({
  checked,
  onChange,
  disabled,
  busy,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  busy?: boolean;
  label: string;
}) {
  return (
    <div className="mt-4 flex flex-col items-center gap-2">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={
          checked
            ? 'relative inline-flex h-[46px] w-[92px] items-center rounded-full border border-emerald-300/40 bg-[linear-gradient(135deg,#0f766e_0%,#0d9488_100%)] px-3 text-[12px] font-bold uppercase tracking-wide text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.3),0_14px_30px_-14px_rgba(16,185,129,0.9)] transition disabled:cursor-not-allowed disabled:opacity-60'
            : 'relative inline-flex h-[46px] w-[92px] items-center justify-end rounded-full border border-white/10 bg-white/15 px-3 text-[12px] font-bold uppercase tracking-wide text-navy-500 shadow-[inset_0_1px_2px_rgba(0,0,0,0.35)] transition disabled:cursor-not-allowed disabled:opacity-60'
        }
      >
        <span className={checked ? 'pl-1' : 'pr-1'}>{checked ? 'On' : 'Off'}</span>
        <span
          className={
            checked
              ? 'absolute right-1 top-1 h-[38px] w-[38px] rounded-full bg-white shadow-[0_2px_8px_rgba(0,0,0,0.45)] transition-transform duration-200 ease-spring'
              : 'absolute left-1 top-1 h-[38px] w-[38px] rounded-full bg-white/90 shadow-[0_2px_8px_rgba(0,0,0,0.45)] transition-transform duration-200 ease-spring'
          }
        />
      </button>
      {busy && <span className="text-[10.5px] text-navy-400">Saving…</span>}
    </div>
  );
}

/* ------------------------------------------------------------------ guest */

function GuestHome({ user }: { user: AppUser }) {
  const data = useData();
  const events = visibleEvents(user, data.accessEvents).slice(0, 6);
  const entrance = data.entrances.find((item) => item.entranceId === user.entranceIds[0]);

  return (
    <div className="space-y-4">
      <h1 className="text-[24px] font-semibold tracking-tight text-navy-900">
        Welcome, {user.displayName}
      </h1>
      <Alert tone="info" title="Guest access">
        Guests only see their own access history. Remote unlock, cameras and administration require an
        invitation with the matching permission from the building owner.
      </Alert>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="card flex items-center gap-3 px-4 py-3.5">
          <IconTile icon="home" tone="brand" />
          <div>
            <p className="text-[11.5px] text-navy-500">Assigned entrance</p>
            <p className="text-[15px] font-semibold text-navy-900">{entrance?.name ?? 'None'}</p>
          </div>
        </div>
        <div className="card flex items-center gap-3 px-4 py-3.5">
          <IconTile icon="shield" tone="violet" />
          <div>
            <p className="text-[11.5px] text-navy-500">Role</p>
            <p className="text-[15px] font-semibold text-navy-900">Guest</p>
          </div>
        </div>
      </div>
      <Card>
        <h2 className="border-b border-white/[0.07] px-5 py-3.5 text-[14px] font-semibold text-navy-900">
          Your access history
        </h2>
        {events.length === 0 ? (
          <p className="px-5 py-10 text-center text-[13px] text-navy-400">
            No events recorded for your account yet.
          </p>
        ) : (
          <ul className="divide-y divide-white/[0.07]">
            {events.map((event) => (
              <li key={event.eventId} className="flex items-center gap-3 px-5 py-3">
                <IconTile icon="activity" tone="slate" size="sm" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] text-navy-800">{event.entranceName}</p>
                  <p className="text-[11.5px] text-navy-400">{formatDateTime(event.timestamp)}</p>
                </div>
                <StatusPill status={event.result} />
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
