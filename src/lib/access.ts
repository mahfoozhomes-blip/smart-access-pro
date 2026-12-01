import type { Tenant } from './types';

/**
 * Access-window policy shared by the browser and mirrored by the edge
 * functions. A tenancy may start slightly late on the device clock, so the
 * start check carries the same one-minute grace the backend uses.
 */
export const TENANT_START_GRACE_MS = 60_000;

type AccessWindow = Pick<Tenant, 'validFrom' | 'validUntil' | 'noExpiry'>;

/** End of the window in epoch milliseconds, or null when it never ends. */
export function tenantWindowEndsAt(
  tenant: AccessWindow | null | undefined,
): number | null {
  if (!tenant || tenant.noExpiry === true) return null;
  const until = Date.parse(String(tenant.validUntil ?? ''));
  return Number.isFinite(until) ? until : null;
}

/** True once the configured end date/time has passed. */
export function hasTenantAccessEnded(
  tenant: AccessWindow | null | undefined,
  now = Date.now(),
): boolean {
  const until = tenantWindowEndsAt(tenant);
  return until !== null && until <= now;
}

/** True while the configured start/end window allows access. */
export function tenantWindowIsOpen(
  tenant: AccessWindow | null | undefined,
  now = Date.now(),
): boolean {
  if (!tenant) return false;
  const from = Date.parse(String(tenant.validFrom ?? ''));
  if (Number.isFinite(from) && from > now + TENANT_START_GRACE_MS) return false;
  const until = tenantWindowEndsAt(tenant);
  return until === null || until > now;
}

export type TenantAccessDenial = 'revoked' | 'not-started' | 'expired';

/** Why a tenancy cannot unlock right now, or null when it can. */
export function tenantAccessDenial(
  tenant: Tenant | null | undefined,
  now = Date.now(),
): TenantAccessDenial | null {
  if (!tenant) return null;
  if (tenant.status !== 'active') return 'revoked';
  if (!tenantWindowIsOpen(tenant, now)) {
    return hasTenantAccessEnded(tenant, now) ? 'expired' : 'not-started';
  }
  return null;
}

/** True only for an active tenancy whose configured window is open. */
export function tenantAccessIsActive(
  tenant: Tenant | null | undefined,
  now = Date.now(),
): boolean {
  return Boolean(tenant) && tenantAccessDenial(tenant, now) === null;
}

export const TENANT_ACCESS_DENIAL_MESSAGES: Record<TenantAccessDenial, string> = {
  revoked: 'Access has been revoked. Restore it in Users.',
  'not-started': 'The access period has not started yet.',
  expired: 'The access period has ended. Extend the end date in Users.',
};
