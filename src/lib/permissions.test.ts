import { describe, expect, it } from 'vitest';
import type { AppUser, Device } from './types';
import {
  authorizeUnlock,
  can,
  canAccessEntrance,
  canViewCamera,
  cameraVisibleToUser,
  navItemsFor,
  permissionsForUser,
  ROLE_PERMISSIONS,
} from './permissions';

const baseUser: AppUser = {
  uid: 'u-1',
  email: 'user@example.com',
  displayName: 'Test User',
  role: 'tenant',
  entranceIds: ['ent-main'],
  cameraIds: ['cam-main'],
  extraPermissions: [],
  remoteUnlockEnabled: true,
  status: 'active',
  createdAt: '2025-01-01T00:00:00.000Z',
  isDemo: false,
};

const device: Device = {
  deviceId: 'esp32-main',
  deviceName: 'Main',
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

const camera = {
  cameraId: 'cam-main',
  name: 'Main gate',
  entranceId: 'ent-main',
  floorId: 'floor-ground',
  protocol: 'rtsp' as const,
  status: 'online' as const,
  streamConfigured: true,
  viewerUrl: null,
  audioEnabled: false,
  adapter: 'go2rtc',
  isDemo: false,
  createdAt: '2025-01-01T00:00:00.000Z',
};

describe('role permission matrix', () => {
  it('gives owners every defined permission', () => {
    const owner = { ...baseUser, role: 'owner' as const };
    expect(permissionsForUser(owner).size).toBe(ROLE_PERMISSIONS.owner.length);
    expect(can(owner, 'users.manage')).toBe(true);
    expect(can(owner, 'credentials.manage')).toBe(true);
  });

  it('does not let family members manage credentials or users', () => {
    const parent = { ...baseUser, role: 'parent' as const };
    expect(can(parent, 'credentials.manage')).toBe(false);
    expect(can(parent, 'users.manage')).toBe(false);
    expect(can(parent, 'device.remoteUnlock')).toBe(true);
    expect(can(parent, 'events.viewAll')).toBe(true);
  });

  it('restricts tenants to their own events and no administration', () => {
    expect(can(baseUser, 'events.viewOwn')).toBe(true);
    expect(can(baseUser, 'events.viewAll')).toBe(false);
    expect(can(baseUser, 'tenants.manage')).toBe(false);
    expect(can(baseUser, 'cameras.manage')).toBe(false);
  });

  it('gives guests no remote unlock and no camera management', () => {
    const guest = { ...baseUser, role: 'guest' as const, entranceIds: [] };
    expect(can(guest, 'device.remoteUnlock')).toBe(false);
    expect(can(guest, 'cameras.view')).toBe(false);
    expect(can(guest, 'events.viewOwn')).toBe(true);
  });

  it('strips all permissions from disabled accounts', () => {
    const disabled = { ...baseUser, status: 'disabled' as const };
    expect(permissionsForUser(disabled).size).toBe(0);
    expect(can(disabled, 'events.viewOwn')).toBe(false);
  });

  it('honours explicit extra permissions', () => {
    const withExtra = { ...baseUser, extraPermissions: ['cameras.manage' as const] };
    expect(can(withExtra, 'cameras.manage')).toBe(true);
  });
});

describe('entrance scoping', () => {
  it('lets the owner reach every entrance', () => {
    const owner = { ...baseUser, role: 'owner' as const, entranceIds: [] };
    expect(canAccessEntrance(owner, 'ent-unknown')).toBe(true);
  });

  it('limits tenants to assigned entrances', () => {
    expect(canAccessEntrance(baseUser, 'ent-main')).toBe(true);
    expect(canAccessEntrance(baseUser, 'ent-floor-2')).toBe(false);
  });
});

describe('camera visibility', () => {
  it('requires both the permission and an assignment', () => {
    expect(canViewCamera(baseUser, camera)).toBe(true);
    expect(canViewCamera({ ...baseUser, cameraIds: [] }, camera)).toBe(false);
    expect(canViewCamera({ ...baseUser, role: 'guest' as const }, camera)).toBe(false);
  });

  it('uses tenant camera grants when a tenancy is present', () => {
    const tenant = {
      tenantId: 'ten-1',
      fullName: 'Tenant',
      email: 't@example.com',
      phone: '',
      floorId: 'floor-ground',
      floorName: 'Ground',
      entranceId: 'ent-main',
      status: 'active' as const,
      validFrom: '2025-01-01T00:00:00.000Z',
      validUntil: '2027-01-01T00:00:00.000Z',
      permissions: { remoteUnlock: true, cameraIds: ['cam-other'] },
      isDemo: false,
      createdAt: '2025-01-01T00:00:00.000Z',
    };
    expect(cameraVisibleToUser({ ...baseUser, cameraIds: [] }, camera, tenant)).toBe(false);
    expect(
      cameraVisibleToUser({ ...baseUser, cameraIds: [] }, camera, {
        ...tenant,
        permissions: { ...tenant.permissions, cameraIds: ['cam-main'] },
      }),
    ).toBe(true);
  });
});

describe('unlock authorisation', () => {
  it('allows an active tenant with the permission enabled', () => {
    expect(authorizeUnlock(baseUser, device).allowed).toBe(true);
  });

  it('blocks a tenant whose remote access switch is off', () => {
    const denied = authorizeUnlock({ ...baseUser, remoteUnlockEnabled: false }, device);
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('remote-access-disabled');
  });

  it('blocks an offline controller before any command is created', () => {
    const denied = authorizeUnlock(baseUser, { ...device, status: 'offline' });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('device-offline');
  });

  it('blocks a user without the entrance assignment', () => {
    const denied = authorizeUnlock(baseUser, { ...device, entranceId: 'ent-floor-2' });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('entrance-not-allowed');
  });

  it('blocks guests and disabled accounts', () => {
    expect(authorizeUnlock({ ...baseUser, role: 'guest' }, device).allowed).toBe(false);
    expect(authorizeUnlock({ ...baseUser, status: 'disabled' }, device).allowed).toBe(false);
    expect(authorizeUnlock(null, device).allowed).toBe(false);
  });

  it('requires the firmware capability flag', () => {
    const denied = authorizeUnlock(baseUser, {
      ...device,
      capabilities: { ...device.capabilities, remoteUnlock: false },
    });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('capability-missing');
  });
});

describe('navigation filtering', () => {
  it('hides administration pages from tenants', () => {
    const paths = navItemsFor(baseUser).map((item) => item.to);
    expect(paths).toContain('/remote-access');
    expect(paths).not.toContain('/tenants');
    expect(paths).not.toContain('/devices');
  });

  it('shows administration pages to owners', () => {
    const owner = { ...baseUser, role: 'owner' as const };
    const paths = navItemsFor(owner).map((item) => item.to);
    expect(paths).toEqual(
      expect.arrayContaining(['/devices', '/fingerprints', '/rfid', '/tenants', '/invitations']),
    );
  });
});
