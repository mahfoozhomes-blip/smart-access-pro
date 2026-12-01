import type { AccessEvent, AppUser, CameraConfig, Device, Tenant } from './types';
import { can, canAccessEntrance, cameraVisibleToUser } from './permissions';

/**
 * Client-side scoping helpers. The same filters are enforced server-side by
 * security rules; these keep the UI honest for role-restricted accounts.
 */
export function visibleEvents(user: AppUser | null, events: AccessEvent[]): AccessEvent[] {
  if (!user) return [];
  if (can(user, 'events.viewAll')) {
    // A controller-reported exit press can arrive before its entrance has been
    // resolved. The owner still needs to see it in the log rather than having
    // the only record of the press filtered out of the page.
    return events.filter(
      (event) =>
        event.entranceId ? canAccessEntrance(user, event.entranceId) : user.role === 'owner',
    );
  }
  if (can(user, 'events.viewOwn')) {
    return events.filter((event) => event.userId === user.uid);
  }
  return [];
}

export function visibleDevices(user: AppUser | null, devices: Device[]): Device[] {
  if (!user) return [];
  return devices.filter((device) => canAccessEntrance(user, device.entranceId));
}

export function visibleCameras(
  user: AppUser | null,
  cameras: CameraConfig[],
  tenant?: Tenant | null,
): CameraConfig[] {
  if (!user) return [];
  return cameras.filter((camera) => cameraVisibleToUser(user, camera, tenant) && canAccessEntrance(user, camera.entranceId));
}
