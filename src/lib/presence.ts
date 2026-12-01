import type { Device, DeviceStatus } from './types';

/**
 * Controller presence.
 *
 * A powered-off ESP32 cannot write "offline" about itself, so the stored
 * status flag alone can stay "online" forever after the controller loses
 * power. Presence is therefore derived from the last heartbeat timestamp:
 * anything older than the online window is offline, no matter what the stored
 * row says. The window is 2.5 heartbeats at the firmware's 30 s cadence: one
 * lost heartbeat is tolerated, two in a row are reported as offline. It stays
 * inside the backend's 90 s unlock/enrollment gate, so the UI is always at
 * least as strict as the server that will judge the request.
 */
export const DEVICE_ONLINE_WINDOW_MS = 75_000;
/** Extra tolerance for a heartbeat whose timestamp is slightly ahead (clock skew). */
const CLOCK_SKEW_TOLERANCE_MS = 15_000;
/** How often the UI re-evaluates presence while sitting idle. */
export const DEVICE_PRESENCE_TICK_MS = 5_000;
/** How often the app re-reads controller telemetry in the background. */
export const DEVICE_POLL_INTERVAL_MS = 15_000;
/** A cached device is trusted for an unlock request only while this fresh. */
export const DEVICE_CACHE_TRUST_MS = 45_000;

export function deviceHeartbeatAgeMs(device: Device, now: number = Date.now()): number | null {
  const seen = Date.parse(device.lastSeen ?? '');
  return Number.isFinite(seen) ? now - seen : null;
}

/** True only while the controller is reporting heartbeats right now. */
export function isDeviceFresh(
  device: Device,
  maxAgeMs: number = DEVICE_ONLINE_WINDOW_MS,
  now: number = Date.now(),
): boolean {
  const age = deviceHeartbeatAgeMs(device, now);
  if (age === null) return false;
  return age >= -CLOCK_SKEW_TOLERANCE_MS && age <= maxAgeMs;
}

/**
 * The status shown in the UI. A stored "offline" is respected, a stored
 * "online" needs a fresh heartbeat, and a never-seen controller stays
 * "unknown" rather than being reported as a connected device.
 */
export function effectiveDeviceStatus(device: Device, now: number = Date.now()): DeviceStatus {
  if (device.status === 'offline') return 'offline';
  if (isDeviceFresh(device, DEVICE_ONLINE_WINDOW_MS, now)) return 'online';
  if (device.status === 'unknown' && !device.lastSeen) return 'unknown';
  return 'offline';
}

/** Returns the same array reference when nothing changed, to avoid re-renders. */
export function applyPresence(devices: Device[], now: number = Date.now()): Device[] {
  let changed = false;
  const next = devices.map((device) => {
    const status = effectiveDeviceStatus(device, now);
    if (status === device.status) return device;
    changed = true;
    return { ...device, status };
  });
  return changed ? next : devices;
}
