import type { AccessEvent, AppUser, Device, EventSource, EventType, EventResult, CredentialType } from './types';

export function createId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${rand}`;
}

export function buildAccessEvent(input: {
  user?: AppUser | null;
  device?: Device | null;
  entranceName?: string;
  userName?: string;
  userId?: string | null;
  credentialType: CredentialType;
  credentialReference: string;
  eventType?: EventType;
  result: EventResult;
  source: EventSource;
  note?: string;
  isDemo: boolean;
  timestamp?: string;
}): AccessEvent {
  return {
    eventId: createId('evt'),
    deviceId: input.device?.deviceId ?? null,
    entranceId: input.device?.entranceId ?? '',
    entranceName: input.entranceName ?? '',
    userId: input.userId ?? input.user?.uid ?? null,
    userName: input.userName ?? input.user?.displayName ?? 'Unknown',
    actorRole: input.user?.role,
    credentialType: input.credentialType,
    credentialReference: input.credentialReference,
    eventType: input.eventType ?? 'access',
    result: input.result,
    timestamp: input.timestamp ?? new Date().toISOString(),
    source: input.source,
    controllerId: input.device?.deviceId ?? null,
    note: input.note,
    isDemo: input.isDemo,
  };
}
