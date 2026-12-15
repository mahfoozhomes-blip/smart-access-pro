import type {
  AppUser,
  CameraConfig,
  Device,
  Permission,
  Role,
  Tenant,
} from './types';

export type { Permission };

export const ROLES: Role[] = ['owner', 'parent', 'tenant', 'guest'];

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner / Super Admin',
  parent: 'Parent / Family Member',
  tenant: 'Tenant',
  guest: 'Guest / Invited User',
};

export const ROLE_SHORT: Record<Role, string> = {
  owner: 'Owner',
  parent: 'Family',
  tenant: 'Tenant',
  guest: 'Guest',
};

/**
 * Baseline permission matrix. These are the SAME rules enforced by the Cloud
 * Functions and mirrored in firestore.rules — the frontend never decides alone.
 */
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  owner: [
    'users.manage',
    'devices.manage',
    'credentials.manage',
    'tenants.manage',
    'cameras.manage',
    'cameras.view',
    'events.viewAll',
    'events.viewOwn',
    'device.remoteUnlock',
    'settings.manage',
    'invitations.manage',
    'intercom.use',
  ],
  parent: [
    'cameras.view',
    'events.viewAll',
    'events.viewOwn',
    'device.remoteUnlock',
    'intercom.use',
  ],
  tenant: ['cameras.view', 'events.viewOwn', 'device.remoteUnlock'],
  guest: ['events.viewOwn'],
};

export const PERMISSION_LABELS: Record<Permission, string> = {
  'users.manage': 'Manage users',
  'devices.manage': 'Manage devices',
  'credentials.manage': 'Manage RFID, fingerprints & proximity',
  'tenants.manage': 'Manage tenants',
  'cameras.manage': 'Manage cameras',
  'cameras.view': 'View cameras',
  'events.viewAll': 'View all access events',
  'events.viewOwn': 'View own access events',
  'device.remoteUnlock': 'Request remote unlock',
  'settings.manage': 'Manage system settings',
  'invitations.manage': 'Manage invitations',
  'intercom.use': 'Use video intercom',
};

export function permissionsForUser(user: AppUser | null | undefined): Set<Permission> {
  if (!user || user.status !== 'active') return new Set();
  const base = ROLE_PERMISSIONS[user.role] ?? [];
  return new Set<Permission>([...base, ...(user.extraPermissions ?? [])]);
}

export function can(user: AppUser | null | undefined, permission: Permission): boolean {
  return permissionsForUser(user).has(permission);
}

export function canAccessEntrance(user: AppUser | null | undefined, entranceId: string): boolean {
  if (!user || user.status !== 'active') return false;
  if (user.role === 'owner') return true;
  if (user.entranceIds.includes('*')) return true;
  return user.entranceIds.includes(entranceId);
}

export function canViewCamera(user: AppUser | null | undefined, camera: CameraConfig): boolean {
  if (!can(user, 'cameras.view')) return false;
  if (user?.role === 'owner') return true;
  return Boolean(user?.cameraIds?.includes(camera.cameraId));
}

export function cameraVisibleToUser(
  user: AppUser | null | undefined,
  camera: CameraConfig,
  tenant?: Tenant | null,
): boolean {
  if (!can(user, 'cameras.view')) return false;
  if (user?.role === 'owner') return true;
  if (tenant && camera.entranceId === tenant.entranceId) {
    return tenant.permissions.cameraIds.includes(camera.cameraId);
  }
  return Boolean(user?.cameraIds?.includes(camera.cameraId));
}

export type UnlockDenial =
  | 'signed-out'
  | 'account-disabled'
  | 'missing-permission'
  | 'entrance-not-allowed'
  | 'remote-access-disabled'
  | 'device-offline'
  | 'device-unknown'
  | 'capability-missing';

export interface UnlockAuthorization {
  allowed: boolean;
  reason?: UnlockDenial;
  message?: string;
}

export const UNLOCK_DENIAL_MESSAGES: Record<UnlockDenial, string> = {
  'signed-out': 'You must be signed in to request remote access.',
  'account-disabled': 'Your account is disabled. Contact the building owner.',
  'missing-permission': 'Your role is not permitted to request remote unlock.',
  'entrance-not-allowed': 'You do not have permission for this entrance.',
  'remote-access-disabled':
    'Remote access is switched off for your account. Enable it in your dashboard first.',
  'device-offline':
    'The controller is offline, so no command can be delivered. Remote unlock is unavailable.',
  'device-unknown': 'This controller has not reported a heartbeat yet.',
  'capability-missing': 'This controller does not support remote unlock firmware.',
};

/**
 * Server-side equivalent lives in functions/src/unlock.ts. This is the UI-facing
 * pre-check only; the backend re-checks everything before queuing a command.
 */
export function authorizeUnlock(
  user: AppUser | null | undefined,
  device: Device | null | undefined,
): UnlockAuthorization {
  if (!user) return { allowed: false, reason: 'signed-out', message: UNLOCK_DENIAL_MESSAGES['signed-out'] };
  if (user.status !== 'active')
    return { allowed: false, reason: 'account-disabled', message: UNLOCK_DENIAL_MESSAGES['account-disabled'] };
  if (!can(user, 'device.remoteUnlock'))
    return { allowed: false, reason: 'missing-permission', message: UNLOCK_DENIAL_MESSAGES['missing-permission'] };
  if (user.role === 'tenant' && !user.remoteUnlockEnabled)
    return {
      allowed: false,
      reason: 'remote-access-disabled',
      message: UNLOCK_DENIAL_MESSAGES['remote-access-disabled'],
    };
  if (!device)
    return { allowed: false, reason: 'device-unknown', message: UNLOCK_DENIAL_MESSAGES['device-unknown'] };
  if (!canAccessEntrance(user, device.entranceId))
    return {
      allowed: false,
      reason: 'entrance-not-allowed',
      message: UNLOCK_DENIAL_MESSAGES['entrance-not-allowed'],
    };
  if (!device.capabilities.remoteUnlock)
    return {
      allowed: false,
      reason: 'capability-missing',
      message: UNLOCK_DENIAL_MESSAGES['capability-missing'],
    };
  if (device.status !== 'online')
    return { allowed: false, reason: 'device-offline', message: UNLOCK_DENIAL_MESSAGES['device-offline'] };
  return { allowed: true };
}

/** Navigation is filtered by permission, not just hidden with CSS. */
export interface NavItem {
  to: string;
  label: string;
  icon: string;
  permission?: Permission;
  roles?: Role[];
  section: 'main' | 'admin' | 'system';
}

export const NAV_ITEMS: NavItem[] = [
  { to: '/', label: 'Dashboard', icon: 'dashboard', section: 'main' },
  { to: '/remote-access', label: 'Remote Access', icon: 'unlock', section: 'main', permission: 'device.remoteUnlock' },
  { to: '/cameras', label: 'Cameras', icon: 'camera', section: 'main', permission: 'cameras.view' },
  { to: '/events', label: 'Access Stream', icon: 'activity', section: 'main' },
  { to: '/devices', label: 'Devices', icon: 'chip', section: 'admin', permission: 'devices.manage' },
  { to: '/fingerprints', label: 'Fingerprints', icon: 'fingerprint', section: 'admin', permission: 'credentials.manage' },
  { to: '/rfid', label: 'RFID Cards', icon: 'card', section: 'admin', permission: 'credentials.manage' },
  { to: '/proximity', label: 'Proximity', icon: 'wifi', section: 'admin', permission: 'credentials.manage' },
  { to: '/tenants', label: 'Tenants', icon: 'users', section: 'admin', permission: 'tenants.manage' },
  { to: '/invitations', label: 'Invitations', icon: 'whatsapp', section: 'admin', permission: 'invitations.manage' },
  { to: '/settings', label: 'Settings', icon: 'settings', section: 'system' },
];

export function navItemsFor(user: AppUser | null): NavItem[] {
  return NAV_ITEMS.filter((item) => {
    if (!user) return false;
    if (item.permission && !can(user, item.permission)) return false;
    if (item.roles && !item.roles.includes(user.role)) return false;
    return true;
  });
}
