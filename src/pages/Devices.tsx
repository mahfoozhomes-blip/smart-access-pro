import { useState } from 'react';
import { Icon } from '../components/Icon';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardHeader,
  CopyButton,
  Field,
  IconButton,
  Input,
  Modal,
  PageHeader,
  Select,
  StatusPill,
  Toggle,
  useToast,
} from '../components/ui';
import { createId } from '../lib/events';
import { relativeTime } from '../lib/format';
import type { Device } from '../lib/types';
import { useAuth, useData } from '../state/AppProvider';

const CAPABILITY_LABELS: Record<keyof Device['capabilities'], string> = {
  rfid: 'RC522 RFID',
  fingerprint: 'R307S fingerprint',
  oled: 'SSD1306 OLED',
  joystick: 'Joystick',
  buzzer: 'Buzzer',
  rgbLed: 'RGB LED',
  remoteUnlock: 'Remote unlock',
  rfidEnrollment: 'RFID enrollment',
  fingerprintEnrollment: 'Fingerprint enrollment',
  proximityEnrollment: 'BLE proximity',
};

export function Devices() {
  const data = useData();
  const { demoMode } = useAuth();
  const [editing, setEditing] = useState<Device | null>(null);
  const [formOpen, setFormOpen] = useState(false);

  const openAdd = () => {
    setEditing(null);
    setFormOpen(true);
  };

  return (
    <div>
      <PageHeader
        title="Devices"
        description="ESP32 controllers, their firmware and the last telemetry each one reported. A record here describes the controller; it does not make a controller reachable."
        badge={demoMode ? <Badge tone="demo">Demo devices</Badge> : undefined}
        actions={
          <Button icon="plus" onClick={openAdd}>
            Register controller
          </Button>
        }
      />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {data.devices.map((device) => {
          const entrance = data.entrances.find((e) => e.entranceId === device.entranceId);
          return (
            <Card key={device.deviceId}>
              <CardHeader
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    {device.deviceName}
                    <StatusPill status={device.status} />
                  </span>
                }
                description={`${entrance?.name ?? 'Unassigned entrance'} · ${device.model}`}
                action={
                  <IconButton
                    icon="edit"
                    label={`Edit ${device.deviceName}`}
                    onClick={() => {
                      setEditing(device);
                      setFormOpen(true);
                    }}
                  />
                }
              />
              <div className="grid grid-cols-2 gap-px border-b border-white/10 bg-navy-100 sm:grid-cols-4">
                <Cell label="Firmware" value={device.firmwareVersion} />
                <Cell label="Last heartbeat" value={relativeTime(device.lastSeen)} />
                <Cell label="Reported lock" value={device.lastReportedLockState} />
                <Cell label="Release" value={`${(device.unlockDurationMs / 1000).toFixed(1)} s`} />
              </div>
              <div className="space-y-4 p-5">
                <div>
                  <p className="telemetry mb-2">Capabilities</p>
                  <div className="flex flex-wrap gap-1.5">
                    {(Object.keys(CAPABILITY_LABELS) as (keyof Device['capabilities'])[]).map((capability) => (
                      <span
                        key={capability}
                        className={
                          device.capabilities[capability]
                            ? 'inline-flex items-center gap-1 rounded-md bg-emerald-400/[0.12] px-2 py-1 text-[11px] font-medium text-emerald-200'
                            : 'inline-flex items-center gap-1 rounded-md bg-navy-50 px-2 py-1 text-[11px] text-navy-400 line-through'
                        }
                      >
                        <Icon
                          name={device.capabilities[capability] ? 'check' : 'close'}
                          className="h-3 w-3"
                        />
                        {CAPABILITY_LABELS[capability]}
                      </span>
                    ))}
                  </div>
                </div>

                <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[12px]">
                  <div className="flex justify-between gap-2">
                    <dt className="shrink-0 text-navy-400">Device ID</dt>
                    <dd className="flex min-w-0 items-center gap-1.5">
                      <span className="mono truncate text-[11px] text-navy-600">{device.deviceId}</span>
                      <CopyButton value={device.deviceId} label="Copy device ID" compact />
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-navy-400">IP</dt>
                    <dd className="truncate font-mono text-[11.5px] text-navy-600">{device.ipAddress ?? '—'}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-navy-400">Door sensor</dt>
                    <dd className="text-navy-600">{device.hasDoorSensor ? 'Fitted' : 'Not fitted'}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-navy-400">Lock reported</dt>
                    <dd className="text-navy-600">{relativeTime(device.lockStateReportedAt)}</dd>
                  </div>
                </dl>

                {device.status !== 'online' && (
                  <Alert tone="warning">
                    This controller has no recent heartbeat. Remote unlock, enrollment and live status are
                    unavailable until it reconnects. Local RFID and fingerprint access at the door still works.
                  </Alert>
                )}
              </div>
            </Card>
          );
        })}
      </div>

      <Card className="mt-4">
        <CardHeader
          title="Device communication"
          description="How the app talks to the ESP32-S3 controller."
          action={<Badge tone="neutral">HTTPS · v1</Badge>}
        />
        <div className="grid grid-cols-1 gap-4 p-5 sm:grid-cols-2">
          <ol className="space-y-2.5 text-[12.5px] leading-relaxed text-navy-600">
            {[
              'Controller connects to Wi-Fi and calls POST /api/device/heartbeat with its device token.',
              'Backend stores telemetry (status, firmware, lock state, last seen).',
              'An authorised user requests unlock; the backend validates role and entrance scope.',
              'Backend queues a signed, expiring command (20 s TTL, unique ID, replay-protected).',
              'Controller polls GET /api/device/commands, executes the timed relay release and acknowledges.',
              'Backend records the acknowledgement and the PWA shows the confirmed result.',
            ].map((step, index) => (
              <li key={step} className="flex gap-2.5">
                <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-navy-100 text-[10.5px] font-semibold text-navy-600">
                  {index + 1}
                </span>
                {step}
              </li>
            ))}
          </ol>
          <div className="space-y-3 text-[12.5px] leading-relaxed text-navy-600">
            <Alert tone="info" title="Firmware safety rules">
              The relay release duration is enforced in firmware and never exceeds the configured maximum. An
              expired or failed command must not activate the relay. MQTT over TLS can replace polling later
              without frontend changes.
            </Alert>
            <p className="text-[11.5px] text-navy-400">
              Protocol reference: <span className="font-mono">docs/esp32-protocol.md</span> · device auth:
              per-device token hashed server-side in <span className="font-mono">deviceSecrets</span> (never
              readable by clients).
            </p>
          </div>
        </div>
      </Card>

      <DeviceForm open={formOpen} device={editing} onClose={() => setFormOpen(false)} />
    </div>
  );
}

function Cell({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-[#1b2536] px-4 py-3">
      <p className="telemetry">{label}</p>
      <p className="mono mt-1 truncate text-[12.5px] font-medium capitalize text-navy-800">{value}</p>
    </div>
  );
}

function blankDevice(): Device {
  return {
    deviceId: `esp32-${createId('dev').slice(4, 12)}`,
    deviceName: '',
    model: 'ESP32-S3 N16R8',
    entranceId: '',
    floorId: '',
    status: 'offline',
    firmwareVersion: 'not provisioned',
    lastSeen: null,
    lastReportedLockState: 'unknown',
    lockStateReportedAt: null,
    hasDoorSensor: false,
    unlockDurationMs: 3000,
    capabilities: {
      rfid: true,
      fingerprint: true,
      oled: true,
      joystick: true,
      buzzer: true,
      rgbLed: true,
      remoteUnlock: true,
      rfidEnrollment: true,
      fingerprintEnrollment: true,
      proximityEnrollment: true,
    },
    proximityRssiThreshold: -77,
    proximityCooldownMs: 30000,
    ipAddress: null,
    isDemo: false,
    createdAt: new Date().toISOString(),
  };
}

function DeviceForm({
  open,
  device,
  onClose,
}: {
  open: boolean;
  device: Device | null;
  onClose: () => void;
}) {
  const data = useData();
  const toast = useToast();
  const [draft, setDraft] = useState<Device>(() => blankDevice());
  const [initialised, setInitialised] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const key = `${open}-${device?.deviceId ?? 'new'}`;
  if (open && initialised !== key) {
    setInitialised(key);
    setDraft(
      device
        ? {
            ...device,
            capabilities: { ...blankDevice().capabilities, ...device.capabilities },
          }
        : blankDevice(),
    );
    setError(null);
  }

  // Touch devices have no arrow keys, so the ± buttons mirror the native
  // 500 ms step and clamp to the firmware-supported range.
  const stepDuration = (delta: number) => {
    setDraft((current) => {
      const value = Number(current.unlockDurationMs) || 3000;
      return {
        ...current,
        unlockDurationMs: Math.min(20000, Math.max(500, Math.round(value) + delta)),
      };
    });
  };

  const save = async () => {
    if (!draft.deviceName.trim()) {
      setError('Give the controller a name.');
      return;
    }
    if (!draft.entranceId) {
      setError('Assign the controller to an entrance.');
      return;
    }
    setBusy(true);
    try {
      const entrance = data.entrances.find((e) => e.entranceId === draft.entranceId);
      // The field accepts any millisecond value while typing (1200, 2500, …)
      // and is only clamped once, on save.
      const unlockDurationMs = Math.min(
        20000,
        Math.max(500, Math.round(Number(draft.unlockDurationMs) || 3000)),
      );
      const proximityRssiThreshold = Math.min(
        -30,
        Math.max(-90, Math.round(Number(draft.proximityRssiThreshold ?? -77))),
      );
      const proximityCooldownMs = Math.min(
        300000,
        Math.max(5000, Math.round(Number(draft.proximityCooldownMs ?? 30000))),
      );
      await data.saveDevice({
        ...draft,
        deviceName: draft.deviceName.trim(),
        floorId: entrance?.floorId ?? draft.floorId,
        unlockDurationMs,
        proximityRssiThreshold,
        proximityCooldownMs,
      });
      toast.success(
        device ? 'Controller updated' : 'Controller record created',
        device ? 'Changes are stored server-side.' : 'The controller still needs its device token and first heartbeat before it becomes online.',
      );
      onClose();
    } catch (err) {
      toast.error('Could not save controller', err instanceof Error ? err.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={device ? 'Edit controller' : 'Register controller'}
      description="A registration record does not connect hardware. The ESP32 must be flashed with its device ID and token and send its first heartbeat."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void save()} loading={busy}>
            {device ? 'Save changes' : 'Create record'}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Controller name" htmlFor="dev-name" className="sm:col-span-2">
          <Input
            id="dev-name"
            value={draft.deviceName}
            onChange={(e) => setDraft({ ...draft, deviceName: e.target.value })}
            placeholder="Floor 2 Controller"
          />
        </Field>
        <Field label="Entrance" htmlFor="dev-entrance">
          <Select
            id="dev-entrance"
            value={draft.entranceId}
            onChange={(e) => setDraft({ ...draft, entranceId: e.target.value })}
          >
            <option value="">Select an entrance…</option>
            {data.entrances.map((entrance) => (
              <option key={entrance.entranceId} value={entrance.entranceId}>
                {entrance.name} · {entrance.floorName}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Firmware version" htmlFor="dev-fw">
          <Input
            id="dev-fw"
            value={draft.firmwareVersion}
            onChange={(e) => setDraft({ ...draft, firmwareVersion: e.target.value })}
            placeholder="2.4.1"
          />
        </Field>
        <Field
          label="Unlock duration (ms)"
          htmlFor="dev-duration"
          hint="500–20 000 ms in 500 ms steps. Use the buttons on a phone, arrow keys on a keyboard, or type a value such as 1200 or 2500."
        >
          <div className="flex items-stretch gap-1.5">
            <button
              type="button"
              aria-label="Decrease unlock duration by 500 milliseconds"
              onClick={() => stepDuration(-500)}
              disabled={draft.unlockDurationMs <= 500}
              className="inline-flex w-12 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-[#0f1622] text-[15px] font-semibold text-navy-700 transition hover:border-emerald-300/30 hover:text-brand-300 disabled:cursor-not-allowed disabled:opacity-40 sm:w-11"
            >
              −
            </button>
            <Input
              id="dev-duration"
              type="number"
              inputMode="numeric"
              min={500}
              max={20000}
              step={500}
              value={draft.unlockDurationMs}
              onChange={(e) => {
                const next = e.target.value === '' ? 0 : Number(e.target.value);
                if (!Number.isFinite(next)) return;
                setDraft({ ...draft, unlockDurationMs: next });
              }}
              className="text-center"
            />
            <button
              type="button"
              aria-label="Increase unlock duration by 500 milliseconds"
              onClick={() => stepDuration(500)}
              disabled={draft.unlockDurationMs >= 20000}
              className="inline-flex w-12 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-[#0f1622] text-[15px] font-semibold text-navy-700 transition hover:border-emerald-300/30 hover:text-brand-300 disabled:cursor-not-allowed disabled:opacity-40 sm:w-11"
            >
              +
            </button>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {[500, 1200, 2000, 2500, 3000, 5000, 10000, 15000, 20000].map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setDraft({ ...draft, unlockDurationMs: value })}
                className={
                  draft.unlockDurationMs === value
                    ? 'rounded-md bg-brand-600 px-2 py-1 text-[10.5px] font-semibold text-white'
                    : 'rounded-md border border-white/10 px-2 py-1 text-[10.5px] font-medium text-navy-500 transition hover:border-emerald-300/30 hover:text-brand-300'
                }
              >
                {value} ms
              </button>
            ))}
          </div>
        </Field>
        <Field label="Device ID" htmlFor="dev-id" hint="Must match the ID compiled into the firmware.">
          <Input id="dev-id" value={draft.deviceId} readOnly className="bg-navy-50 font-mono text-[12px]" />
        </Field>
        <Field
          label="Proximity RSSI threshold (dBm)"
          htmlFor="dev-prox-rssi"
          hint="About -75 to -80 dBm for 3 to 4 metres. A stronger signal is a higher number."
        >
          <Input
            id="dev-prox-rssi"
            type="number"
            min={-90}
            max={-30}
            step={1}
            value={draft.proximityRssiThreshold ?? -77}
            onChange={(e) =>
              setDraft({ ...draft, proximityRssiThreshold: Number(e.target.value) })
            }
          />
        </Field>
        <Field
          label="Proximity cooldown (ms)"
          htmlFor="dev-prox-cooldown"
          hint="Time after a proximity unlock before it can trigger again."
        >
          <Input
            id="dev-prox-cooldown"
            type="number"
            min={5000}
            max={300000}
            step={1000}
            value={draft.proximityCooldownMs ?? 30000}
            onChange={(e) =>
              setDraft({ ...draft, proximityCooldownMs: Number(e.target.value) })
            }
          />
        </Field>

        <div className="sm:col-span-2 space-y-3 rounded-xl border border-white/10 bg-navy-50/60 p-3.5">
          <Toggle
            checked={draft.capabilities.remoteUnlock}
            onChange={(next) =>
              setDraft({ ...draft, capabilities: { ...draft.capabilities, remoteUnlock: next } })
            }
            label="Firmware supports remote unlock"
            description="Only enable when the flashed firmware implements the command endpoint and timed release."
          />
          <Toggle
            checked={draft.capabilities.fingerprintEnrollment}
            onChange={(next) =>
              setDraft({ ...draft, capabilities: { ...draft.capabilities, fingerprintEnrollment: next } })
            }
            label="Firmware supports fingerprint enrollment"
            description="Templates are created and stored on the R307S sensor; the backend only records the slot ID."
          />
          <Toggle
            checked={draft.capabilities.proximityEnrollment !== false}
            onChange={(next) =>
              setDraft({ ...draft, capabilities: { ...draft.capabilities, proximityEnrollment: next } })
            }
            label="Firmware supports Bluetooth proximity"
            description="Enables Bluetooth pairing and 1-metre proximity auto-unlock on the controller."
          />
          <Toggle
            checked={draft.hasDoorSensor}
            onChange={(next) => setDraft({ ...draft, hasDoorSensor: next })}
            label="Door-position sensor fitted"
            description="Only enable if a physical sensor reports open/closed. Otherwise the app shows controller-reported state only."
          />
        </div>

        {error && (
          <div className="sm:col-span-2">
            <Alert tone="danger">{error}</Alert>
          </div>
        )}
      </div>
    </Modal>
  );
}
