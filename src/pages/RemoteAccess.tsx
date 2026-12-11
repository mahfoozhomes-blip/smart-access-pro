import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  PageHeader,
  StatusPill,
  useToast,
} from '../components/ui';
import { formatDateTime, relativeTime, formatTime } from '../lib/format';
import { authorizeUnlock, canAccessEntrance } from '../lib/permissions';
import type { Device, UnlockCommand } from '../lib/types';
import { unlockResultLabel } from '../lib/unlock';
import { warmUnlockFunction, type UnlockOutcome } from '../services/unlockService';
import { useAuth, useData } from '../state/AppProvider';

export function RemoteAccess() {
  const { user, demoMode, mode } = useAuth();
  const data = useData();

  // Warm the unlock function while this screen is open, so the tap does not
  // wait for a cold isolate to boot (that boot lands on the tap otherwise).
  useEffect(() => {
    if (mode === 'supabase') warmUnlockFunction();
  }, [mode]);

  const devices = useMemo(
    () => data.devices.filter((device) => canAccessEntrance(user, device.entranceId)),
    [data.devices, user],
  );

  const commands = useMemo(() => {
    const list = [...data.unlockCommands].sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    return list.filter((command) => (user?.role === 'owner' ? true : command.requestedBy === user?.uid)).slice(0, 8);
  }, [data.unlockCommands, user]);

  return (
    <div>
      <PageHeader
        title="Remote access"
        description="Each request is authorised by the backend, delivered to the controller and confirmed with an acknowledgement. A sent command is not an open door."
        badge={demoMode ? <Badge tone="demo">Demo simulation</Badge> : undefined}
        actions={
          <Link to="/cameras">
            <Button variant="secondary" icon="camera">
              View cameras
            </Button>
          </Link>
        }
      />

      {demoMode && (
        <Alert tone="warning" className="mb-4" title="Demo mode">
          Unlocks here are simulated in the browser and never reach an ESP32. The confirmation lifecycle
          (pending → acknowledged) is real application logic; the relay is not.
        </Alert>
      )}

      {devices.length === 0 ? (
        <Card>
          <EmptyState
            icon="chip"
            title="No entrance assigned"
            description="Your account has no entrance controller assigned. Ask the building owner to grant access first."
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {devices.map((device) => (
            <EntranceCard key={device.deviceId} device={device} />
          ))}
        </div>
      )}

      <Card className="mt-4">
        <CardHeader title="Recent unlock commands" description="Command lifecycle as recorded by the backend." />
        {commands.length === 0 ? (
          <EmptyState icon="clock" title="No commands yet" description="Remote unlock attempts will be listed here with their result." />
        ) : (
          <div className="table-wrap">
            <table className="w-full">
              <thead>
                <tr>
                  <th className="th">Requested</th>
                  <th className="th">By</th>
                  <th className="th hidden sm:table-cell">Command</th>
                  <th className="th hidden md:table-cell">Expires</th>
                  <th className="th">Status</th>
                </tr>
              </thead>
              <tbody>
                {commands.map((command) => (
                  <tr key={command.commandId} className="table-row">
                    <td className="td" title={formatDateTime(command.requestedAt)}>
                      {relativeTime(command.requestedAt)}
                    </td>
                    <td className="td font-medium text-navy-800">{command.requestedByName}</td>
                    <td className="td hidden font-mono text-[11.5px] text-navy-500 sm:table-cell">
                      {command.commandId.slice(0, 14)}…
                    </td>
                    <td className="td hidden text-[12px] text-navy-400 md:table-cell">
                      {formatTime(command.expiresAt)}
                    </td>
                    <td className="td">
                      <CommandStatus command={command} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

function CommandStatus({ command }: { command: UnlockCommand }) {
  switch (command.status) {
    case 'acknowledged':
      return <Badge tone="success" dot>Acknowledged</Badge>;
    case 'failed':
      return <Badge tone="danger" dot>Failed</Badge>;
    case 'expired':
      return <Badge tone="warning" dot>Expired</Badge>;
    default:
      return <Badge tone="info" dot>Pending</Badge>;
  }
}

function EntranceCard({ device }: { device: Device }) {
  const { user, demoMode } = useAuth();
  const data = useData();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'sending' | 'queued'>('idle');
  const [outcome, setOutcome] = useState<UnlockOutcome | null>(null);
  // The tenant's phone shows the unlock immediately instead of waiting for the
  // heartbeat acknowledgement, then falls back to the reported state.
  const [optimistic, setOptimistic] = useState<'idle' | 'unlocking' | 'unlocked'>('idle');
  const optimisticTimer = useRef<number | null>(null);

  const entrance = data.entrances.find((e) => e.entranceId === device.entranceId);
  const camera = data.cameras.find((c) => c.entranceId === device.entranceId);
  const gate = authorizeUnlock(user, device);

  useEffect(
    () => () => {
      if (optimisticTimer.current !== null) window.clearTimeout(optimisticTimer.current);
    },
    [],
  );

  const showOptimisticUnlock = () => {
    if (optimisticTimer.current !== null) window.clearTimeout(optimisticTimer.current);
    setOptimistic('unlocked');
    optimisticTimer.current = window.setTimeout(
      () => setOptimistic('idle'),
      Math.min(Math.max(device.unlockDurationMs, 500), 20_000) + 1_200,
    );
  };

  const handleUnlock = async () => {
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
        showOptimisticUnlock();
      });
      setOutcome(result);
      if (result.acknowledged) {
        toast.success('Controller acknowledged the unlock', 'The firmware releases the lock for its configured duration.');
      } else {
        toast.error('Unlock not confirmed', unlockResultLabel(result.command));
      }
    } catch (err) {
      setOptimistic('idle');
      toast.error('Unlock failed', err instanceof Error ? err.message : 'The command could not be sent.');
    } finally {
      setBusy(false);
      setPhase('idle');
    }
  };

  return (
    <Card className="flex flex-col">
      <CardHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {entrance?.name ?? 'Entrance'}
            <StatusPill status={device.status} />
          </span>
        }
        description={`${entrance?.floorName ?? '—'} · ${device.deviceName}`}
        action={<Badge tone="neutral">{device.model}</Badge>}
      />

      <div className="grid grid-cols-2 gap-px overflow-hidden border-b border-white/10 bg-navy-100 sm:grid-cols-4">
        <Metric label="Controller" value={device.status === 'online' ? 'Online' : device.status === 'unknown' ? 'Unknown' : 'Offline'} />
        <Metric
          label="Lock (reported)"
          value={
            optimistic === 'unlocked'
              ? 'unlocked (timed release)'
              : optimistic === 'unlocking'
                ? 'unlocking…'
                : device.lastReportedLockState
          }
          hint={device.lockStateReportedAt ? relativeTime(device.lockStateReportedAt) : 'never'}
        />
        <Metric label="Last seen" value={relativeTime(device.lastSeen)} hint={device.firmwareVersion} />
        <Metric label="Release time" value={`${(device.unlockDurationMs / 1000).toFixed(1)} s`} hint="firmware-timed" />
      </div>

      <div className="flex flex-1 flex-col gap-4 p-5">
        <div className="flex items-start gap-2 rounded-xl bg-navy-50 px-3.5 py-3 text-[12px] leading-relaxed text-navy-500">
          <Icon name="info" className="mt-0.5 h-4 w-4 shrink-0 text-navy-400" />
          <p>
            “{device.lastReportedLockState}” is the controller's last report
            {device.hasDoorSensor ? ' with a door-position sensor' : ''}. No door-position sensor is fitted, so
            this app never claims the door is physically open.
          </p>
        </div>

        {!gate.allowed && (
          <Alert tone={gate.reason === 'device-offline' ? 'warning' : 'danger'}>{gate.message}</Alert>
        )}

        {busy && (
          <div className="flex items-center gap-3 rounded-xl border border-brand-100 bg-emerald-400/10/60 px-3.5 py-3">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-emerald-300/30 border-t-brand-600" />
            <div>
              <p className="text-[12.5px] font-medium text-brand-800">
                {optimistic === 'unlocked'
                  ? 'Door unlocked — releasing now'
                  : phase === 'queued'
                    ? 'Waiting for controller acknowledgement…'
                    : 'Sending the unlock request…'}
              </p>
              <p className="text-[11.5px] text-brand-300">
                {optimistic === 'unlocked'
                  ? 'The timed release is running; the controller will confirm it shortly.'
                  : phase === 'queued'
                    ? 'The command expires automatically. No relay state is assumed.'
                    : 'Authorising your account and queuing a short-lived command.'}
              </p>
            </div>
          </div>
        )}

        {outcome && !busy && <OutcomePanel outcome={outcome} />}

        <div className="mt-auto flex flex-wrap items-center gap-2">
          <Button
            size="lg"
            icon="unlock"
            onClick={() => void handleUnlock()}
            disabled={!gate.allowed || busy}
            className="flex-1"
          >
            {optimistic === 'unlocked'
              ? 'Unlocked — releasing…'
              : busy
                ? phase === 'queued'
                  ? 'Confirming…'
                  : 'Sending…'
                : 'Unlock entrance'}
          </Button>
          {camera && (
            <Link to="/cameras">
              <Button variant="secondary" size="lg" icon="camera">
                Camera
              </Button>
            </Link>
          )}
        </div>
      </div>
    </Card>
  );
}

function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="bg-[#1b2536] px-4 py-3">
      <p className="text-[10.5px] font-semibold uppercase tracking-wider text-navy-400">{label}</p>
      <p className="mt-1 truncate text-[13px] font-medium capitalize text-navy-800">{value}</p>
      {hint && <p className="truncate text-[10.5px] text-navy-400">{hint}</p>}
    </div>
  );
}

function OutcomePanel({ outcome }: { outcome: UnlockOutcome }) {
  const { command } = outcome;
  const ok = command.status === 'acknowledged';
  const failed = command.status === 'failed';
  return (
    <div
      className={
        ok
          ? 'animate-confirm-pop rounded-xl border border-emerald-300/25 bg-emerald-400/[0.12] p-3.5'
          : failed
            ? 'animate-confirm-pop rounded-xl border border-coral-400/30 bg-coral-500/15 p-3.5'
            : 'animate-confirm-pop rounded-xl border border-amber-300/25 bg-amber-400/[0.12] p-3.5'
      }
    >
      <div className="flex items-start gap-2.5">
        <Icon
          name={ok ? 'check' : 'alert'}
          className={ok ? 'mt-0.5 h-4 w-4 text-emerald-300' : failed ? 'mt-0.5 h-4 w-4 text-coral-300' : 'mt-0.5 h-4 w-4 text-amber-300'}
        />
        <div className="min-w-0 flex-1">
          <p className={ok ? 'text-[13px] font-semibold text-emerald-900' : failed ? 'text-[13px] font-semibold text-coral-300' : 'text-[13px] font-semibold text-amber-900'}>
            {ok ? 'Unlock acknowledged by the controller' : failed ? 'Controller reported a failure' : 'Command not acknowledged'}
          </p>
          <p className="mt-1 text-[12px] leading-relaxed text-navy-600">{unlockResultLabel(command)}</p>
          <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-navy-500">
            <div className="col-span-2 truncate font-mono">{command.commandId}</div>
            <div>Expired at {formatTime(command.expiresAt)}</div>
            {command.acknowledgedAt && <div>Ack {formatTime(command.acknowledgedAt)}</div>}
          </dl>
        </div>
      </div>
    </div>
  );
}
