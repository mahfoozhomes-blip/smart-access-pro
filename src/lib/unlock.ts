import type { AppUser, Device, UnlockCommand } from './types';
import { authorizeUnlock, type UnlockAuthorization } from './permissions';

/**
 * Remote-unlock command lifecycle (pure, unit-tested).
 *
 * Flow: user request -> server authorises -> unique expiring command ->
 * controller polls -> controller validates -> controller executes (firmware
 * timed release) -> controller acknowledges -> server stores result.
 *
 * A command that fails, expires, is replayed from another device, or arrives
 * after its expiry must never result in a relay activation.
 */

/** A command is only valid for a short window. */
export const UNLOCK_COMMAND_TTL_MS = 20_000;
/** Clock-skew tolerance applied to acknowledgements (server and device clocks). */
export const ACK_CLOCK_SKEW_TOLERANCE_MS = 15_000;
/** Firmware-enforced maximum relay release time; never indefinite. */
export const MAX_UNLOCK_DURATION_MS = 10_000;

export interface BuildUnlockCommandInput {
  user: AppUser;
  device: Device;
  now?: number;
  ttlMs?: number;
  commandId?: string;
  isDemo?: boolean;
}

export function createCommandId(rand: () => number = Math.random): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    out += alphabet[Math.floor(rand() * alphabet.length)];
  }
  return `cmd_${out}`;
}

export function buildUnlockCommand(input: BuildUnlockCommandInput): UnlockCommand {
  const { user, device } = input;
  const now = input.now ?? Date.now();
  const ttl = input.ttlMs ?? UNLOCK_COMMAND_TTL_MS;
  return {
    commandId: input.commandId ?? createCommandId(),
    deviceId: device.deviceId,
    entranceId: device.entranceId,
    requestedBy: user.uid,
    requestedByName: user.displayName,
    commandType: 'remote-unlock',
    requestedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttl).toISOString(),
    status: 'pending',
    acknowledgedAt: null,
    result: null,
    errorCode: null,
    isDemo: input.isDemo ?? false,
  };
}

export function isCommandExpired(command: UnlockCommand, now: number = Date.now()): boolean {
  return new Date(command.expiresAt).getTime() <= now;
}

export function commandTtlRemaining(command: UnlockCommand, now: number = Date.now()): number {
  return Math.max(0, new Date(command.expiresAt).getTime() - now);
}

export interface DeviceAck {
  commandId: string;
  deviceId: string;
  /** Device-side reception time (ms epoch). */
  receivedAt: number;
  result: 'success' | 'failed';
  errorCode?: string;
  relayMs?: number;
}

export type AckRejection =
  | 'command-mismatch'
  | 'device-mismatch'
  | 'expired'
  | 'not-pending'
  | 'ack-too-early';

export interface AckOutcome {
  command: UnlockCommand;
  accepted: boolean;
  rejection?: AckRejection;
}

/**
 * Applies a controller acknowledgement. Results only count when they are for the
 * right command, from the right device, within the validity window.
 */
export function applyAcknowledgement(
  command: UnlockCommand,
  ack: DeviceAck,
  now: number = Date.now(),
): AckOutcome {
  if (command.status !== 'pending') {
    return { command, accepted: false, rejection: 'not-pending' };
  }
  if (ack.commandId !== command.commandId) {
    return { command, accepted: false, rejection: 'command-mismatch' };
  }
  if (ack.deviceId !== command.deviceId) {
    return { command, accepted: false, rejection: 'device-mismatch' };
  }
  if (isCommandExpired(command, now)) {
    return {
      command: { ...command, status: 'expired', result: 'timeout', errorCode: 'command-expired' },
      accepted: false,
      rejection: 'expired',
    };
  }
  if (ack.receivedAt < new Date(command.requestedAt).getTime() - ACK_CLOCK_SKEW_TOLERANCE_MS) {
    return {
      command: { ...command, status: 'failed', result: 'rejected', errorCode: 'ack-before-request' },
      accepted: false,
      rejection: 'ack-too-early',
    };
  }
  const relayMs = Math.min(Math.max(ack.relayMs ?? 0, 0), MAX_UNLOCK_DURATION_MS);
  if (ack.result === 'failed') {
    return {
      command: {
        ...command,
        status: 'failed',
        result: 'device-error',
        acknowledgedAt: new Date(now).toISOString(),
        errorCode: ack.errorCode ?? 'device-rejected',
      },
      accepted: true,
    };
  }
  return {
    command: {
      ...command,
      status: 'acknowledged',
      result: 'success',
      acknowledgedAt: new Date(now).toISOString(),
      errorCode: null,
      relayMs: relayMs || undefined,
    },
    accepted: true,
  };
}

/** Marks a still-pending command as expired (watchdog, used by client + server). */
export function expireIfNeeded(command: UnlockCommand, now: number = Date.now()): UnlockCommand {
  if (command.status === 'pending' && isCommandExpired(command, now)) {
    return { ...command, status: 'expired', result: 'timeout', errorCode: 'command-timeout' };
  }
  return command;
}

export function canRequestUnlock(user: AppUser | null, device: Device | null): UnlockAuthorization {
  return authorizeUnlock(user, device);
}

/** Human-readable result label; never claims the door is physically open. */
export function unlockResultLabel(command: UnlockCommand): string {
  switch (command.status) {
    case 'pending':
      return 'Awaiting controller acknowledgement…';
    case 'acknowledged':
      return 'Controller acknowledged the unlock. The lock releases for the firmware-defined duration.';
    case 'failed':
      if (command.errorCode === 'controller-unlocked-ack-missing') {
        return 'The controller reported an unlock, but its command acknowledgement was not saved. Verify the entrance before retrying.';
      }
      return `Controller reported a failure${command.errorCode ? ` (${command.errorCode})` : ''}. The lock was not released.`;
    case 'expired':
      return 'Command expired before the controller acknowledged it. The physical lock state is unconfirmed.';
    default:
      return 'Unknown command state.';
  }
}
