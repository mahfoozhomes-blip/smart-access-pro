import { describe, expect, it } from 'vitest';
import type { AppUser, Device, UnlockCommand } from './types';
import {
  applyAcknowledgement,
  buildUnlockCommand,
  createCommandId,
  expireIfNeeded,
  isCommandExpired,
  UNLOCK_COMMAND_TTL_MS,
  unlockResultLabel,
} from './unlock';

const NOW = Date.parse('2026-01-01T10:00:00.000Z');

const user: AppUser = {
  uid: 'u-owner',
  email: 'owner@example.com',
  displayName: 'Owner',
  role: 'owner',
  entranceIds: ['*'],
  cameraIds: [],
  extraPermissions: [],
  remoteUnlockEnabled: true,
  status: 'active',
  createdAt: '2025-01-01T00:00:00.000Z',
  isDemo: false,
};

const device: Device = {
  deviceId: 'esp32-main',
  deviceName: 'Main Entrance Controller',
  model: 'ESP32-S3 N16R8',
  entranceId: 'ent-main',
  floorId: 'floor-ground',
  status: 'online',
  firmwareVersion: '2.4.1',
  lastSeen: '2026-01-01T09:59:55.000Z',
  lastReportedLockState: 'locked',
  lockStateReportedAt: '2026-01-01T09:59:55.000Z',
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
  },
  isDemo: false,
  createdAt: '2025-01-01T00:00:00.000Z',
};

function pendingCommand(): UnlockCommand {
  return buildUnlockCommand({ user, device, now: NOW, commandId: 'cmd_TESTCOMMAND01' });
}

describe('buildUnlockCommand', () => {
  it('creates a pending, short-lived command bound to the device and entrance', () => {
    const command = pendingCommand();
    expect(command.status).toBe('pending');
    expect(command.deviceId).toBe(device.deviceId);
    expect(command.entranceId).toBe(device.entranceId);
    expect(command.requestedBy).toBe(user.uid);
    expect(Date.parse(command.expiresAt) - Date.parse(command.requestedAt)).toBe(UNLOCK_COMMAND_TTL_MS);
    expect(command.result).toBeNull();
  });

  it('generates unique command ids', () => {
    const ids = new Set(Array.from({ length: 500 }, () => createCommandId()));
    expect(ids.size).toBe(500);
  });

  it('expires the command once the TTL passes', () => {
    const command = pendingCommand();
    expect(isCommandExpired(command, NOW + 1000)).toBe(false);
    expect(isCommandExpired(command, NOW + UNLOCK_COMMAND_TTL_MS + 1)).toBe(true);
    expect(expireIfNeeded(command, NOW + UNLOCK_COMMAND_TTL_MS + 1).status).toBe('expired');
  });
});

describe('applyAcknowledgement', () => {
  it('accepts a matching acknowledgement inside the window', () => {
    const command = pendingCommand();
    const outcome = applyAcknowledgement(
      command,
      { commandId: command.commandId, deviceId: device.deviceId, receivedAt: NOW + 900, result: 'success', relayMs: 3000 },
      NOW + 1200,
    );
    expect(outcome.accepted).toBe(true);
    expect(outcome.command.status).toBe('acknowledged');
    expect(outcome.command.result).toBe('success');
    expect(outcome.command.acknowledgedAt).toBe(new Date(NOW + 1200).toISOString());
  });

  it('rejects an acknowledgement from another device', () => {
    const command = pendingCommand();
    const outcome = applyAcknowledgement(
      command,
      { commandId: command.commandId, deviceId: 'esp32-other', receivedAt: NOW + 900, result: 'success' },
      NOW + 1200,
    );
    expect(outcome.accepted).toBe(false);
    expect(outcome.rejection).toBe('device-mismatch');
    expect(outcome.command.status).toBe('pending');
  });

  it('rejects an acknowledgement for another command', () => {
    const command = pendingCommand();
    const outcome = applyAcknowledgement(
      command,
      { commandId: 'cmd_OTHER', deviceId: device.deviceId, receivedAt: NOW + 900, result: 'success' },
      NOW + 1200,
    );
    expect(outcome.accepted).toBe(false);
    expect(outcome.rejection).toBe('command-mismatch');
  });

  it('expires a command acknowledged after its deadline (no relay activation)', () => {
    const command = pendingCommand();
    const outcome = applyAcknowledgement(
      command,
      { commandId: command.commandId, deviceId: device.deviceId, receivedAt: NOW + 900, result: 'success' },
      NOW + UNLOCK_COMMAND_TTL_MS + 5,
    );
    expect(outcome.accepted).toBe(false);
    expect(outcome.command.status).toBe('expired');
    expect(outcome.command.errorCode).toBe('command-expired');
  });

  it('rejects an acknowledgement timestamped before the request (replay)', () => {
    const command = pendingCommand();
    const outcome = applyAcknowledgement(
      command,
      { commandId: command.commandId, deviceId: device.deviceId, receivedAt: NOW - 60_000, result: 'success' },
      NOW + 900,
    );
    expect(outcome.accepted).toBe(false);
    expect(outcome.rejection).toBe('ack-too-early');
    expect(outcome.command.status).toBe('failed');
  });

  it('records a device-side failure without claiming success', () => {
    const command = pendingCommand();
    const outcome = applyAcknowledgement(
      command,
      { commandId: command.commandId, deviceId: device.deviceId, receivedAt: NOW + 500, result: 'failed', errorCode: 'relay-fault' },
      NOW + 600,
    );
    expect(outcome.accepted).toBe(true);
    expect(outcome.command.status).toBe('failed');
    expect(outcome.command.result).toBe('device-error');
    expect(outcome.command.errorCode).toBe('relay-fault');
  });

  it('refuses a second acknowledgement for an already-terminated command', () => {
    const command = { ...pendingCommand(), status: 'acknowledged' as const, acknowledgedAt: new Date(NOW).toISOString() };
    const outcome = applyAcknowledgement(
      command,
      { commandId: command.commandId, deviceId: device.deviceId, receivedAt: NOW + 900, result: 'success' },
      NOW + 1000,
    );
    expect(outcome.accepted).toBe(false);
    expect(outcome.rejection).toBe('not-pending');
  });

  it('does not deny a release the controller already reported when the ack was lost', () => {
    const command = {
      ...pendingCommand(),
      status: 'failed' as const,
      result: 'timeout' as const,
      errorCode: 'controller-unlocked-ack-missing',
    };
    const label = unlockResultLabel(command);
    expect(label).toMatch(/reported an unlock/i);
    expect(label).not.toMatch(/not released/i);
  });
});
