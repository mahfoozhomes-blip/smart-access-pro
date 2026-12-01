import { supabase } from '../lib/supabaseClient';

export interface TenantLinkSession {
  invitationId: string;
  tenantName: string;
  entranceName: string;
  canUnlock: boolean;
  reason: string | null;
  /** The person behind the link had Remote access revoked. */
  revoked?: boolean;
  code?: string | null;
  permissionLevel: 'remote-unlock';
}

export interface TenantLinkUnlockResult {
  commandId: string;
  status: 'pending';
  expiresAt: string;
  message: string;
}

export interface TenantLinkStatus {
  commandId: string;
  status: 'pending' | 'acknowledged' | 'failed' | 'expired';
  acknowledged: boolean;
  errorCode: string | null;
}

async function invokeTenantLink<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('tenant-link', { body });
  if (error) {
    let detail = error.message || 'The tenant link service is unavailable.';
    const context = (error as { context?: unknown }).context;
    if (context instanceof Response) {
      try {
        const payload = (await context.clone().json()) as { error?: unknown };
        if (typeof payload.error === 'string') detail = payload.error;
      } catch {
        // Keep the SDK message when the function does not return JSON.
      }
    }
    throw new Error(detail);
  }
  const payload = data as { error?: unknown } | null;
  if (payload && typeof payload.error === 'string') throw new Error(payload.error);
  return data as T;
}

export function loadTenantLinkSession(token: string): Promise<TenantLinkSession> {
  return invokeTenantLink<TenantLinkSession>({ token, action: 'session' }).then((result) => ({
    ...result,
    permissionLevel: 'remote-unlock',
    reason: result.reason ?? null,
  }));
}

export function requestTenantLinkUnlock(token: string): Promise<TenantLinkUnlockResult> {
  return invokeTenantLink<TenantLinkUnlockResult>({ token, action: 'unlock' });
}

export function getTenantLinkStatus(token: string, commandId: string): Promise<TenantLinkStatus> {
  return invokeTenantLink<TenantLinkStatus>({ token, action: 'status', commandId });
}
