import { describe, expect, it } from 'vitest';
import {
  buildCredentialLabels,
  credentialPeople,
  credentialPersonAccess,
  enrichAccessEvents,
  isUnrecognizedCard,
} from './credentials';
import { normalizeUid } from './format';
import type {
  AccessEvent,
  AppUser,
  FingerprintRecord,
  RfidCard,
  Role,
  Tenant,
} from './types';

function user(uid: string, role: Role, tenantId?: string): AppUser {
  return {
    uid,
    email: `${uid}@example.com`,
    displayName: uid,
    role,
    entranceIds: ['ent_1'],
    cameraIds: [],
    extraPermissions: [],
    remoteUnlockEnabled: false,
    status: 'active',
    tenantId,
    createdAt: '2026-01-01T00:00:00.000Z',
    isDemo: true,
  };
}

function card(overrides: Partial<RfidCard>): RfidCard {
  return {
    cardId: 'card_1',
    uid: '04A21B9C',
    label: 'Controller card 1',
    assignedUserId: null,
    assignedName: 'Unassigned',
    role: 'unknown',
    entranceId: 'ent_1',
    registeredAt: '2026-01-01T00:00:00.000Z',
    enabled: true,
    source: 'device',
    ...overrides,
  };
}

function fingerprint(overrides: Partial<FingerprintRecord>): FingerprintRecord {
  return {
    recordId: 'fp_1',
    sensorTemplateId: 7,
    label: 'Fingerprint 7',
    assignedUserId: null,
    assignedName: 'Unassigned',
    role: 'unknown',
    entranceId: 'ent_1',
    registeredAt: '2026-01-01T00:00:00.000Z',
    enabled: true,
    source: 'device',
    ...overrides,
  };
}

function tenant(fullName: string): Tenant {
  return {
    tenantId: 'ten_1',
    fullName,
    email: '',
    phone: '',
    floorId: 'floor_1',
    floorName: 'First floor',
    entranceId: 'ent_1',
    status: 'active',
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: '2027-01-01T00:00:00.000Z',
    permissions: { remoteUnlock: true, cameraIds: [] },
    isDemo: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function event(overrides: Partial<AccessEvent>): AccessEvent {
  return {
    eventId: 'evt_1',
    deviceId: 'dev_1',
    entranceId: 'ent_1',
    entranceName: 'Flat 3',
    userId: null,
    userName: 'Card 04A21B9C',
    credentialType: 'rfid',
    credentialReference: '04:A2:1B:9C',
    eventType: 'access',
    result: 'granted',
    timestamp: '2026-01-02T10:00:00.000Z',
    source: 'device',
    isDemo: true,
    ...overrides,
  };
}

describe('enrichAccessEvents', () => {
  it('gives an RFID event the Tenant role the administrator assigned to the card', () => {
    const labels = buildCredentialLabels(
      [card({ role: 'tenant', label: 'Nadir card' })],
      [],
      [user('owner_1', 'owner')],
      [tenant('Nadir Haddad')],
    );

    const [enriched] = enrichAccessEvents([event({})], labels);

    expect(enriched.actorRole).toBe('tenant');
    expect(enriched.userName).toBe('Tenant Nadir card');
  });

  it('falls back to the assigned account role when the credential category is unknown', () => {
    const labels = buildCredentialLabels(
      [card({ role: 'unknown', assignedUserId: 'tenant_1', assignedName: 'Nadir' })],
      [],
      [user('tenant_1', 'tenant', 'ten_1')],
      [tenant('Nadir')],
    );

    const [enriched] = enrichAccessEvents([event({})], labels);

    expect(enriched.actorRole).toBe('tenant');
  });

  it('attributes an unassigned card whose label matches a tenancy record', () => {
    const labels = buildCredentialLabels(
      [card({ label: 'Amina Flat 3' })],
      [],
      [user('owner_1', 'owner')],
      [tenant('Amina Flat 3')],
    );

    const [enriched] = enrichAccessEvents([event({ userName: 'Amina Flat 3' })], labels);

    expect(enriched.actorRole).toBe('tenant');
  });

  it('shows the assigned person role even when the credential category is stale', () => {
    const labels = buildCredentialLabels(
      [card({ role: 'tenant', assignedUserId: 'guest_1', label: 'Amina card' })],
      [],
      [user('guest_1', 'guest', 'ten_1')],
      [tenant('Amina')],
    );

    const [enriched] = enrichAccessEvents([event({})], labels);

    expect(enriched.actorRole).toBe('guest');
  });

  it('uses the role chosen for a tenancy when its account does not exist yet', () => {
    const labels = buildCredentialLabels(
      [],
      [],
      [user('owner_1', 'owner')],
      [{ ...tenant('Amina Flat 3'), role: 'parent' }],
    );

    const [enriched] = enrichAccessEvents([event({ userName: 'Amina Flat 3' })], labels);

    expect(enriched.actorRole).toBe('parent');
  });

  it('shows the tenancy role on a remote unlock instead of the stored Tenant default', () => {
    const labels = buildCredentialLabels(
      [],
      [],
      // The profile still carries the sign-in default; the tenancy holds the
      // role the administrator actually chose.
      [user('parent_1', 'tenant', 'ten_1')],
      [{ ...tenant('Amina'), role: 'parent' }],
    );

    const [enriched] = enrichAccessEvents(
      [
        event({
          credentialType: 'remote',
          credentialReference: 'cmd_1',
          userId: 'parent_1',
          userName: 'Amina',
          actorRole: 'tenant',
          source: 'remote',
        }),
      ],
      labels,
    );

    expect(enriched.actorRole).toBe('parent');
  });

  it('corrects a stored Tenant role to the guest role assigned on the tenancy', () => {
    const labels = buildCredentialLabels(
      [],
      [],
      [user('guest_1', 'tenant', 'ten_1')],
      [{ ...tenant('Yusuf Flat 2'), role: 'guest' }],
    );

    const [enriched] = enrichAccessEvents(
      [
        event({
          credentialType: 'remote',
          credentialReference: 'cmd_2',
          userId: 'guest_1',
          userName: 'Yusuf Flat 2',
          actorRole: 'tenant',
          source: 'remote',
        }),
      ],
      labels,
    );

    expect(enriched.actorRole).toBe('guest');
  });

  it('shows the tenancy role on a link unlock that stored no user id', () => {
    const labels = buildCredentialLabels(
      [],
      [],
      [user('owner_1', 'owner')],
      [{ ...tenant('Amina Flat 3'), role: 'parent' }],
    );

    const [enriched] = enrichAccessEvents(
      [
        event({
          credentialType: 'remote',
          credentialReference: 'cmd_3',
          userId: null,
          userName: 'Amina Flat 3',
          actorRole: 'tenant',
          source: 'remote',
        }),
      ],
      labels,
    );

    expect(enriched.actorRole).toBe('parent');
  });

  it('resolves fingerprints by sensor slot and keeps an explicit owner role', () => {
    const labels = buildCredentialLabels(
      [],
      [fingerprint({ role: 'tenant', label: 'FP-007' })],
      [user('owner_1', 'owner')],
      [],
    );

    const [tenantEvent, ownerEvent] = enrichAccessEvents(
      [
        event({ credentialType: 'fingerprint', credentialReference: '7', userName: 'Fingerprint 7' }),
        event({
          eventId: 'evt_2',
          credentialType: 'remote',
          credentialReference: 'cmd_1',
          userName: 'Owner',
          actorRole: 'owner',
        }),
      ],
      labels,
    );

    expect(tenantEvent.actorRole).toBe('tenant');
    expect(ownerEvent.actorRole).toBe('owner');
  });

  it('never flags an added or assigned card as unrecognised', () => {
    expect(
      isUnrecognizedCard(
        card({ source: 'device', label: 'Controller card 1', role: 'unknown' }),
      ),
    ).toBe(true);
    expect(
      isUnrecognizedCard(
        card({ source: 'device', label: 'Controller card 1', role: 'unknown', assignedUserId: 'u_1' }),
      ),
    ).toBe(false);
    expect(isUnrecognizedCard(card({ source: 'manual', label: 'Front gate' }))).toBe(false);
    expect(isUnrecognizedCard(card({ source: 'device', label: 'Amina card', role: 'unknown' }))).toBe(false);
    expect(isUnrecognizedCard(card({ source: 'device', role: 'tenant' }))).toBe(false);
    expect(isUnrecognizedCard(card({ source: 'device', enabled: false }))).toBe(false);
  });

  it('matches UIDs written with different separators, case and prefixes', () => {
    expect(normalizeUid(' 04:a2:1b:9c ')).toBe('04A21B9C');
    expect(normalizeUid('UID-04A21B9C')).toBe('04A21B9C');
    expect(normalizeUid('uid_04a21b9c')).toBe('04A21B9C');
    expect(normalizeUid('04 a2 1b 9c')).toBe('04A21B9C');
  });

  it('does not invent a role for an unknown credential', () => {
    const labels = buildCredentialLabels([], [], [user('owner_1', 'owner')], []);

    const [enriched] = enrichAccessEvents([event({ userName: 'Card FFFF' })], labels);

    expect(enriched.actorRole).toBeUndefined();
  });
});

describe('credentialPersonAccess', () => {
  const owner = user('owner_1', 'owner');
  const member = { ...user('tenant_1', 'tenant', 'ten_1'), status: 'disabled' as const };
  const people = credentialPeople([owner, member], [tenant('Nadir')]);

  it('allows a credential for an active person whose method is switched on', () => {
    const person = people.find((item) => item.id === 'tenant_1')!;
    const access = credentialPersonAccess(
      person,
      [owner, { ...member, status: 'active' }],
      [tenant('Nadir')],
      [],
      [],
      'rfid',
    );

    expect(access.active).toBe(true);
    expect(access.methodEnabled).toBe(true);
  });

  it('blocks a revoked account and a revoked tenancy', () => {
    const person = people.find((item) => item.id === 'tenant_1')!;
    const revokedUser = credentialPersonAccess(
      person,
      [owner, member],
      [tenant('Nadir')],
      [],
      [],
      'fingerprint',
    );
    const revokedTenancy = credentialPersonAccess(
      person,
      [owner, { ...member, status: 'active' }],
      [{ ...tenant('Nadir'), status: 'disabled' }],
      [],
      [],
      'fingerprint',
    );

    expect(revokedUser.active).toBe(false);
    expect(revokedTenancy.active).toBe(false);
  });

  it('treats a method with every other credential disabled as switched off', () => {
    const person = people.find((item) => item.id === 'tenant_1')!;
    const access = credentialPersonAccess(
      person,
      [owner, { ...member, status: 'active' }],
      [tenant('Nadir')],
      [card({ cardId: 'card_old', assignedUserId: 'tenant_1', enabled: false })],
      [],
      'rfid',
      'card_new',
    );
    const ownRecordOnly = credentialPersonAccess(
      person,
      [owner, { ...member, status: 'active' }],
      [tenant('Nadir')],
      [card({ cardId: 'card_new', assignedUserId: 'tenant_1', enabled: false })],
      [],
      'rfid',
      'card_new',
    );

    expect(access.methodEnabled).toBe(false);
    expect(ownRecordOnly.methodEnabled).toBe(true);
  });
});
