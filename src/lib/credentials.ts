import { hasTenantAccessEnded } from './access';
import { normalizeUid } from './format';
import type {
  AccessEvent,
  AppUser,
  FingerprintRecord,
  RfidCard,
  Role,
  Tenant,
} from './types';

const ROLE_VALUES = new Set<Role>(['owner', 'parent', 'tenant', 'guest']);

/**
 * A person who can own a credential. "Add user" creates a tenancy first, so a
 * member of staff who has not claimed an invitation has no AppUser yet. The
 * enrolment picker must list both kinds, otherwise it shows only the owner.
 */
export interface CredentialPerson {
  id: string;
  name: string;
  email: string;
  role: Role;
  kind: 'account' | 'tenancy';
}

export function credentialPeople(users: AppUser[], tenants: Tenant[]): CredentialPerson[] {
  const linkedTenantIds = new Set(
    users
      .map((account) => account.tenantId)
      .filter((id): id is string => Boolean(id)),
  );
  const people: CredentialPerson[] = users.map((account) => ({
    id: account.uid,
    name: account.displayName,
    email: account.email,
    role: account.role,
    kind: 'account',
  }));
  for (const tenant of tenants) {
    if (linkedTenantIds.has(tenant.tenantId)) continue;
    people.push({
      id: tenant.tenantId,
      name: tenant.fullName,
      email: tenant.email,
      role: tenant.role ?? 'tenant',
      kind: 'tenancy',
    });
  }
  return people.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Live access state of the person a credential is linked to. Linking must never
 * hand access to a revoked account, so the credential editors use this both to
 * explain the state and to keep the saved record disabled until the person is
 * active again with that method switched on.
 */
export interface CredentialPersonAccess {
  /** The account (and its tenancy, when present) is active. */
  active: boolean;
  /** The person's RFID/fingerprint method still allows access. */
  methodEnabled: boolean;
  /** The person already has at least one other credential of this kind. */
  enrolled: boolean;
  label: string;
  detail: string;
}

function credentialAutoLabel(method: 'rfid' | 'fingerprint', label: string | undefined): boolean {
  const auto = method === 'rfid' ? AUTO_CARD_LABEL : AUTO_FINGERPRINT_LABEL;
  return isAutoLabel(auto, label);
}

/** True for a controller placeholder such as "Fingerprint 3" or "Controller card 04A2". */
export function isAutoCredentialLabel(
  method: 'rfid' | 'fingerprint',
  label: string | undefined,
): boolean {
  return credentialAutoLabel(method, label);
}

export function credentialPersonAccess(
  person: CredentialPerson,
  users: AppUser[],
  tenants: Tenant[],
  cards: RfidCard[],
  fingerprints: FingerprintRecord[],
  method: 'rfid' | 'fingerprint',
  /** The record being edited, so its own on/off state cannot mask the method. */
  excludeRecordId?: string,
): CredentialPersonAccess {
  const account = person.kind === 'account'
    ? users.find((item) => item.uid === person.id)
    : undefined;
  const tenantId = person.kind === 'tenancy' ? person.id : account?.tenantId ?? null;
  const tenant = tenantId ? tenants.find((item) => item.tenantId === tenantId) : undefined;

  // A credential may be linked to the account or to its tenancy; both belong to
  // the same person, so both are checked.
  const subjectIds = new Set<string>([person.id]);
  if (tenantId) subjectIds.add(tenantId);
  for (const linked of users) {
    if (tenantId && linked.tenantId === tenantId) subjectIds.add(linked.uid);
  }

  // An ended access window blocks the person even before the tenancy's stored
  // status is rewritten to Expired, so the credential manager must not offer
  // "Access allowed" for them.
  const active = person.kind === 'account'
    ? Boolean(
        account &&
          account.status === 'active' &&
          (!tenant || (tenant.status === 'active' && !hasTenantAccessEnded(tenant))),
      )
    : Boolean(tenant && tenant.status === 'active' && !hasTenantAccessEnded(tenant));

  const rows = method === 'rfid'
    ? cards.filter(
        (card) => card.cardId !== excludeRecordId &&
          card.assignedUserId && subjectIds.has(card.assignedUserId),
      )
    : fingerprints.filter(
        (record) => record.recordId !== excludeRecordId &&
          record.assignedUserId && subjectIds.has(record.assignedUserId),
      );
  const enrolled = rows.length > 0;
  const anyEnabled = rows.some((row) => row.enabled);
  const methodEnabled = enrolled ? anyEnabled : true;

  if (!active) {
    return {
      active,
      methodEnabled,
      enrolled,
      label: 'User access revoked',
      detail:
        'This person is revoked. The credential is saved disabled and stays blocked until access is restored in Users.',
    };
  }
  if (!methodEnabled) {
    return {
      active,
      methodEnabled,
      enrolled,
      label: `${
        method === 'rfid' ? 'RFID' : 'Fingerprint'
      } disabled for this user`,
      detail:
        'All their other credentials of this type are switched off in Users. Creating or linking this credential enables it; revoke the method again from Users if that is not intended.',
    };
  }
  return {
    active,
    methodEnabled,
    enrolled,
    label: 'Access allowed',
    detail: enrolled
      ? 'This person is active and their method is switched on.'
      : 'This person is active. Linking enables the credential.',
  };
}

/**
 * Labels written by the controller inventory import. Rows carrying one of
 * these are "auto" rows and must lose against a row an administrator named.
 */
const AUTO_CARD_LABEL = /^Controller card\b/i;
const AUTO_FINGERPRINT_LABEL = /^Fingerprint \d+$/i;

function isAutoLabel(pattern: RegExp, label: string | undefined): boolean {
  return pattern.test((label ?? '').trim());
}

function newestFirst(a: string | undefined, b: string | undefined): number {
  const aTime = Date.parse(a ?? '');
  const bTime = Date.parse(b ?? '');
  return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
}

/**
 * Drops duplicate credential rows that describe the same physical credential.
 * A dashboard row (custom label) always wins over a controller-imported row,
 * otherwise the most recent registration is kept. The array order of the first
 * occurrence is preserved so lists do not jump around.
 */
export function dedupeRfidCards(cards: RfidCard[]): RfidCard[] {
  const groups = new Map<string, RfidCard[]>();
  const singles: RfidCard[] = [];

  for (const card of cards) {
    const key = normalizeUid(card.uid ?? '');
    if (!key) {
      singles.push(card);
      continue;
    }
    const group = groups.get(key);
    if (group) group.push(card);
    else groups.set(key, [card]);
  }

  const winners: RfidCard[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      winners.push(group[0]);
      continue;
    }
    const sorted = [...group].sort((a, b) => {
      const aAuto = isAutoLabel(AUTO_CARD_LABEL, a.label);
      const bAuto = isAutoLabel(AUTO_CARD_LABEL, b.label);
      if (aAuto !== bAuto) return aAuto ? 1 : -1;
      return newestFirst(a.registeredAt, b.registeredAt);
    });
    winners.push(sorted[0]);
  }

  if (winners.length === cards.length && singles.length === 0) return cards;

  // Rebuild in the original order, skipping duplicates.
  const keepIds = new Set(winners.map((card) => card.cardId));
  const keepSingleton = new Set(singles.map((card) => card.cardId));
  return cards.filter((card) => keepIds.has(card.cardId) || keepSingleton.has(card.cardId));
}

/**
 * True only for a credential the controller read but nobody has named, assigned
 * or categorised yet. A card added or labelled by an administrator is known,
 * even when it is not linked to an account, so it must never raise the
 * "unrecognised card" banner. Disabled cards are intentional, not unknown.
 */
export function isUnrecognizedCard(card: RfidCard): boolean {
  if (!card.enabled) return false;
  if (card.assignedUserId) return false;
  if (card.source === 'manual') return false;
  if (card.role !== 'unknown') return false;
  const assigned = (card.assignedName ?? '').trim();
  if (assigned && assigned !== 'Unassigned') return false;
  return isAutoLabel(AUTO_CARD_LABEL, card.label ?? '');
}

export function dedupeFingerprints(records: FingerprintRecord[]): FingerprintRecord[] {
  const groups = new Map<string, FingerprintRecord[]>();
  const singles: FingerprintRecord[] = [];

  for (const record of records) {
    const slot = Number(record.sensorTemplateId);
    if (!Number.isInteger(slot) || slot < 1 || slot > 127) {
      singles.push(record);
      continue;
    }
    const key = String(slot);
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }

  const winners: FingerprintRecord[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      winners.push(group[0]);
      continue;
    }
    const sorted = [...group].sort((a, b) => {
      const aAuto = isAutoLabel(AUTO_FINGERPRINT_LABEL, a.label);
      const bAuto = isAutoLabel(AUTO_FINGERPRINT_LABEL, b.label);
      if (aAuto !== bAuto) return aAuto ? 1 : -1;
      return newestFirst(a.registeredAt, b.registeredAt);
    });
    winners.push(sorted[0]);
  }

  if (winners.length === records.length && singles.length === 0) return records;

  const keepIds = new Set(winners.map((record) => record.recordId));
  const keepSingleton = new Set(singles.map((record) => record.recordId));
  return records.filter(
    (record) => keepIds.has(record.recordId) || keepSingleton.has(record.recordId),
  );
}

const ROLE_TITLES: Record<string, string> = {
  owner: 'Owner',
  parent: 'Family',
  tenant: 'Tenant',
  guest: 'Guest',
};

/** Prefixes the credential category, e.g. "Tenant Nadir". */
function withCategory(role: unknown, name: string): string {
  const title = ROLE_TITLES[String(role ?? '').toLowerCase()];
  if (!title || !name) return name;
  if (name.toLowerCase().startsWith(`${title.toLowerCase()} `)) return name;
  return `${title} ${name}`;
}

function displayName(label: string, assignedName: string, auto: RegExp): string {
  const cleanLabel = (label ?? '').trim();
  if (cleanLabel && !isAutoLabel(auto, cleanLabel)) return cleanLabel;
  const assigned = (assignedName ?? '').trim();
  if (assigned && assigned !== 'Unassigned') return assigned;
  return cleanLabel;
}

/** Custom label plus the category the administrator assigned. */
function cardName(card: RfidCard, role: Role | undefined): string {
  return withCategory(role ?? card.role, displayName(card.label, card.assignedName, AUTO_CARD_LABEL));
}

function fingerprintName(record: FingerprintRecord, role: Role | undefined): string {
  return withCategory(
    role ?? record.role,
    displayName(record.label, record.assignedName, AUTO_FINGERPRINT_LABEL),
  );
}

export interface CredentialLabels {
  cards: Map<string, string>;
  fingerprints: Map<string, string>;
  /** Actor role keyed by `rfid:<UID>` or `fp:<slot>`. */
  credentialRoles: Map<string, Role>;
  /** Role of every account, keyed by uid. */
  userRoles: Map<string, Role>;
  /** Lower-case tenant names, with and without the category prefix. */
  tenantNames: Set<string>;
  /** Category chosen for each tenancy, keyed by lower-case name. */
  tenantRoles: Map<string, Role>;
}

/**
 * The role of the person a credential is assigned to is the actual role chosen
 * for that person in Users, so it wins over the category stored on the card or
 * sensor. Unassigned credentials fall back to their own category. `unknown`
 * never wins: it means "nobody has categorised this credential yet", not a
 * fifth category.
 */
function credentialRole(
  role: unknown,
  assignedUserId: string | null,
  personRoles: Map<string, Role>,
): Role | undefined {
  if (assignedUserId) {
    const assigned = personRoles.get(assignedUserId);
    if (assigned) return assigned;
  }
  if (role && ROLE_VALUES.has(role as Role)) return role as Role;
  return undefined;
}

export function buildCredentialLabels(
  cards: RfidCard[],
  records: FingerprintRecord[],
  users: AppUser[] = [],
  tenants: Tenant[] = [],
): CredentialLabels {
  const cardLabels = new Map<string, string>();
  const credentialRoles = new Map<string, Role>();
  // Accounts and tenancy-only people both own credentials; the tenancy id is
  // what "Add user" links a card or fingerprint to before the account exists.
  // The role chosen on the tenancy is the real assignment (Users shows it too),
  // so it wins over the profile's stored role, which a sign-in can leave at the
  // database default ("tenant").
  const tenancyRoles = new Map<string, Role>();
  for (const tenant of tenants) {
    if (tenant.role) tenancyRoles.set(tenant.tenantId, tenant.role);
  }
  const userRoles = new Map<string, Role>(
    users.map((account) => [
      account.uid,
      (account.tenantId ? tenancyRoles.get(account.tenantId) : undefined) ?? account.role,
    ]),
  );
  for (const tenant of tenants) {
    userRoles.set(tenant.tenantId, tenant.role ?? 'tenant');
  }

  for (const card of cards) {
    const key = normalizeUid(card.uid ?? '');
    const role = credentialRole(card.role, card.assignedUserId, userRoles);
    const name = cardName(card, role);
    if (key && name) cardLabels.set(key, name);
    if (key && role) credentialRoles.set(`rfid:${key}`, role);
  }

  const fingerprintLabels = new Map<string, string>();
  for (const record of records) {
    const slot = Number(record.sensorTemplateId);
    const role = credentialRole(record.role, record.assignedUserId, userRoles);
    const name = fingerprintName(record, role);
    if (Number.isInteger(slot) && slot >= 1 && slot <= 127 && name) {
      fingerprintLabels.set(String(slot), name);
    }
    if (Number.isInteger(slot) && slot >= 1 && slot <= 127 && role) {
      credentialRoles.set(`fp:${slot}`, role);
    }
  }

  const tenantNames = new Set<string>();
  const tenantRoles = new Map<string, Role>();
  for (const tenant of tenants) {
    const name = (tenant.fullName ?? '').trim().toLowerCase();
    if (!name) continue;
    tenantNames.add(name);
    tenantNames.add(`tenant ${name}`);
    tenantRoles.set(name, tenant.role ?? 'tenant');
  }

  return {
    cards: cardLabels,
    fingerprints: fingerprintLabels,
    credentialRoles,
    userRoles,
    tenantNames,
    tenantRoles,
  };
}

function resolveEventRole(
  event: AccessEvent,
  labels: CredentialLabels,
  resolvedName: string | undefined,
): Role | undefined {
  // The role currently assigned to the person is the live answer. A role saved
  // on an older event (typically the profile's sign-in default, "tenant") must
  // not keep the badge on Tenant after the administrator chose Family, Guest or
  // Owner, so the resolved person role wins over the stored one.
  if (event.userId) {
    const role = labels.userRoles.get(event.userId);
    if (role) return role;
  }

  let key = '';
  if (event.credentialType === 'rfid') {
    key = `rfid:${normalizeUid(event.credentialReference ?? '')}`;
  } else if (event.credentialType === 'fingerprint') {
    key = `fp:${Number(event.credentialReference)}`;
  }
  if (key) {
    const role = labels.credentialRoles.get(key);
    if (role) return role;
  }

  // A controller event stores only a display name, so a tenancy record with the
  // same name is the remaining way to attribute the entry to a tenant.
  for (const candidate of [resolvedName, event.userName]) {
    const clean = (candidate ?? '')
      .replace(/^\s*(owner|family|tenant|guest)\s+/i, '')
      .trim()
      .toLowerCase();
    if (clean && labels.tenantNames.has(clean)) {
      const tenantRole = labels.tenantRoles.get(clean);
      // Return the actual assigned role instead of defaulting to 'tenant'
      if (tenantRole) return tenantRole;
    }
  }

  // The role the event recorded is the last resort (for example an owner action
  // that carries no user id). It is checked after the live people, credential
  // and tenancy data so a stored default can never shadow them.
  if (event.actorRole && ROLE_VALUES.has(event.actorRole)) return event.actorRole;
  return undefined;
}

/**
 * Resolves the live credential name and the acting role for every access log
 * entry. Old events pick up renames and role fixes too, so an RFID or
 * fingerprint record that an administrator categorised as `Tenant` shows the
 * Tenant badge even though the stored event carries no role at all.
 */
export function enrichAccessEvents(
  events: AccessEvent[],
  labels: CredentialLabels,
): AccessEvent[] {
  let changed = false;
  const next = events.map((event) => {
    let name: string | undefined;
    if (event.credentialType === 'rfid') {
      name = labels.cards.get(normalizeUid(event.credentialReference ?? ''));
    } else if (event.credentialType === 'fingerprint') {
      name = labels.fingerprints.get(String(Number(event.credentialReference)));
    }

    const userName = name && name !== event.userName ? name : event.userName;
    const actorRole = resolveEventRole(event, labels, name);

    if (userName === event.userName && actorRole === event.actorRole) return event;
    changed = true;
    return { ...event, userName, actorRole };
  });
  return changed ? next : events;
}
