/**
 * SMART ACCESS PRO — domain model.
 *
 * Terminology notes (important for honesty of the UI):
 *  - `lastReportedLockState` is the state reported by the controller. Unless the
 *    controller has a door-position sensor (`hasDoorSensor`), this is NOT proof
 *    that a physical door is open or closed.
 *  - Access records describe unlock/authorisation EVENTS, not confirmed entry/exit.
 */

export type Role = 'owner' | 'parent' | 'tenant' | 'guest';

export type Permission =
  | 'users.manage'
  | 'devices.manage'
  | 'credentials.manage'
  | 'tenants.manage'
  | 'cameras.manage'
  | 'cameras.view'
  | 'events.viewAll'
  | 'events.viewOwn'
  | 'device.remoteUnlock'
  | 'settings.manage'
  | 'invitations.manage'
  | 'intercom.use';

export interface AppUser {
  uid: string;
  email: string;
  displayName: string;
  role: Role;
  entranceIds: string[]; // '*' means every entrance (owner)
  cameraIds: string[];
  extraPermissions: Permission[];
  /** Tenant/family switch: may this account request remote access at all? */
  remoteUnlockEnabled: boolean;
  status: 'active' | 'disabled';
  /** Tenancy record this account belongs to. `null` after the tenancy is deleted. */
  tenantId?: string | null;
  phone?: string;
  createdAt: string;
  /** Demo accounts are never mixed with real accounts. */
  isDemo: boolean;
}

export interface Floor {
  floorId: string;
  name: string;
  level: number;
}

export interface Entrance {
  entranceId: string;
  name: string;
  floorId: string;
  floorName: string;
  description?: string;
  /**
   * Card UIDs permanently deleted at this entrance. The controller heartbeat
   * must never re-import them from a stale hardware inventory.
   */
  deletedCardUids?: string[];
  /** Fingerprint slots permanently deleted for this entrance's R307S sensor. */
  deletedFingerprintSlots?: number[];
  /** BLE identities permanently deleted for this entrance's proximity reader. */
  deletedProximityIds?: string[];
}

export type LockState = 'locked' | 'unlocked' | 'unknown';
export type DeviceStatus = 'online' | 'offline' | 'unknown';

export interface DeviceCapabilities {
  rfid: boolean;
  fingerprint: boolean;
  oled: boolean;
  joystick: boolean;
  buzzer: boolean;
  rgbLed: boolean;
  remoteUnlock: boolean;
  rfidEnrollment: boolean;
  fingerprintEnrollment: boolean;
  /** BLE proximity pairing and scanning. Missing means supported by the firmware. */
  proximityEnrollment?: boolean;
}

export interface Device {
  deviceId: string;
  deviceName: string;
  model: string;
  entranceId: string;
  floorId: string;
  status: DeviceStatus;
  firmwareVersion: string;
  lastSeen: string | null;
  lastReportedLockState: LockState;
  lockStateReportedAt: string | null;
  /** True only when a physical door-position sensor is installed. */
  hasDoorSensor: boolean;
  unlockDurationMs: number;
  /**
   * Website Party Mode. While true the firmware holds the relay released and
   * bypasses its auto-relock countdown until the flag is turned off again.
   */
  partyMode?: boolean;
  partyModeUpdatedAt?: string | null;
  /** RSSI threshold in dBm for 1 m proximity unlock (about -60 to -65). */
  proximityRssiThreshold?: number;
  /** Milliseconds to wait after a proximity unlock before it can trigger again. */
  proximityCooldownMs?: number;
  capabilities: DeviceCapabilities;
  ipAddress?: string | null;
  /** Last RFID/fingerprint/proximity inventory reported by the controller. */
  inventory?: {
    cards: string[];
    fingerprints: number[];
    proximity?: Array<{ id: string; irk?: string }>;
  };
  isDemo: boolean;
  createdAt: string;
}

export type CredentialRole = Role | 'unknown';

/** The independent ways a person can be granted access. */
export type AccessMethod = 'remote' | 'rfid' | 'fingerprint' | 'proximity';

export interface RfidCard {
  cardId: string;
  uid: string;
  label: string;
  assignedUserId: string | null;
  assignedName: string;
  role: CredentialRole;
  entranceId: string;
  registeredAt: string;
  enabled: boolean;
  /** True while an access revoke disabled this card; restoring access re-enables it. */
  suspendedForAccess?: boolean;
  /** demo = sample, device = read by the controller, manual = typed by an admin */
  source: 'demo' | 'device' | 'manual';
}

export interface FingerprintRecord {
  recordId: string;
  /** Slot ID inside the R307S sensor. Templates never leave the sensor. */
  sensorTemplateId: number;
  label: string;
  assignedUserId: string | null;
  assignedName: string;
  role: CredentialRole;
  entranceId: string;
  registeredAt: string;
  enabled: boolean;
  /** True while an access revoke disabled this fingerprint record. */
  suspendedForAccess?: boolean;
  source: 'demo' | 'device';
}

/** A bonded phone that may unlock the door by Bluetooth proximity. */
export interface ProximityCredential {
  proximityId: string;
  /** Normalised BLE identity: phone MAC/identity address or IRK identifier. */
  bleAddress: string;
  /** Optional long-term key reported by the controller during pairing. */
  irk?: string;
  label: string;
  assignedUserId: string | null;
  assignedName: string;
  role: CredentialRole;
  entranceId: string;
  registeredAt: string;
  enabled: boolean;
  /** True while an access revoke disabled this proximity credential. */
  suspendedForAccess?: boolean;
  source: 'demo' | 'device';
}

export type TenantStatus = 'active' | 'pending' | 'expired' | 'disabled';

export interface TenantPermissions {
  remoteUnlock: boolean;
  cameraIds: string[];
}

export interface Tenant {
  tenantId: string;
  fullName: string;
  /**
   * Access category chosen when the administrator creates the user. It is
   * written to the linked profile's `role` column and used to label the
   * person's access-log entries. Older tenancy rows have no value and mean
   * `tenant`.
   */
  role?: Role;
  email: string;
  phone: string;
  floorId: string;
  floorName: string;
  entranceId: string;
  status: TenantStatus;
  validFrom: string;
  validUntil: string;
  /** True for "Until I disable": the tenancy stays active until revoked. */
  noExpiry?: boolean;
  permissions: TenantPermissions;
  isDemo: boolean;
  createdAt: string;
}

export type CredentialType =
  | 'rfid'
  | 'fingerprint'
  | 'proximity'
  | 'remote'
  | 'admin'
  /** Physical GPIO 3 push exit switch; no credential or account is involved. */
  | 'exit'
  | 'unknown'
  | 'system';
export type EventType = 'access' | 'unlock-command' | 'enrollment' | 'device' | 'admin' | 'invitation';
/**
 * `revoked` is a refusal for a credential the backend knows is revoked (revoked
 * account, switched-off credential, or one deleted permanently), so the log can
 * distinguish it from an unknown/unauthorised attempt.
 */
export type EventResult = 'granted' | 'denied' | 'revoked' | 'info';
export type EventSource = 'device' | 'remote' | 'admin' | 'system';

export interface AccessEvent {
  eventId: string;
  deviceId: string | null;
  entranceId: string;
  entranceName: string;
  userId: string | null;
  userName: string;
  /** Role of the account that performed the action, when known. */
  actorRole?: Role;
  credentialType: CredentialType;
  credentialReference: string;
  eventType: EventType;
  result: EventResult;
  timestamp: string;
  source: EventSource;
  controllerId?: string | null;
  note?: string;
  isDemo: boolean;
}

export type UnlockCommandStatus = 'pending' | 'acknowledged' | 'failed' | 'expired';

export interface UnlockCommand {
  commandId: string;
  deviceId: string;
  entranceId: string;
  requestedBy: string;
  requestedByName: string;
  commandType: 'remote-unlock';
  requestedAt: string;
  expiresAt: string;
  status: UnlockCommandStatus;
  acknowledgedAt?: string | null;
  result?: 'success' | 'device-error' | 'timeout' | 'rejected' | null;
  errorCode?: string | null;
  /** Relay release time the controller actually reported in its acknowledgement. */
  relayMs?: number;
  isDemo: boolean;
}

export type CameraProtocol = 'rtsp' | 'onvif' | 'hls' | 'webrtc';
export type CameraStatus = 'online' | 'offline' | 'unconfigured' | 'unknown';

export interface CameraConfig {
  cameraId: string;
  name: string;
  entranceId: string;
  floorId: string;
  protocol: CameraProtocol;
  status: CameraStatus;
  /** True only when a gateway stream URL has been provisioned server-side. */
  streamConfigured: boolean;
  /**
   * Public, credential-free viewer URL produced by the streaming gateway.
   * RTSP URLs and camera passwords must never be stored here.
   */
  viewerUrl?: string | null;
  /**
   * Optional go2rtc API base (e.g. http://192.168.1.20:1984). When set with
   * `webrtcSrc`, the app opens its own WebRTC session so it can add a
   * microphone track; the iframe viewer is then only a fallback.
   */
  webrtcUrl?: string | null;
  /** go2rtc stream name used for the WebRTC talk session. */
  webrtcSrc?: string | null;
  audioEnabled: boolean;
  /** Gateway adapter type, e.g. 'go2rtc', 'mediamtx', 'onvif'. */
  adapter: string;
  isDemo: boolean;
  createdAt: string;
}

export type InvitationStatus = 'active' | 'revoked' | 'expired' | 'used';
export type InvitationPermission = 'remote-unlock' | 'view-only';

export interface Invitation {
  invitationId: string;
  token: string;
  tenantName: string;
  phone: string;
  tenantId?: string | null;
  /** Set when the invitation was created for a user account without a tenancy record. */
  recipientUserId?: string | null;
  entranceId: string;
  permissionLevel: InvitationPermission;
  validFrom: string;
  validUntil: string;
  /** When true, the invitation stays active until it is manually revoked. */
  noExpiry?: boolean;
  maxUses: number;
  uses: number;
  status: InvitationStatus;
  /** Set when a user revoke suspended the link; restoring access reactivates it. */
  suspendedForAccess?: boolean;
  createdAt: string;
  createdBy: string;
  isDemo: boolean;
}

export interface CollectionMap {
  users: AppUser;
  devices: Device;
  entrances: Entrance;
  floors: Floor;
  tenants: Tenant;
  rfidCards: RfidCard;
  fingerprintRecords: FingerprintRecord;
  proximityCredentials: ProximityCredential;
  accessEvents: AccessEvent;
  unlockCommands: UnlockCommand;
  cameras: CameraConfig;
  invitations: Invitation;
}

export type CollectionName = keyof CollectionMap;
