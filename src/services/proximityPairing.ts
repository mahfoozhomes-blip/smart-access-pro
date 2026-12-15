import { supabase } from '../lib/supabaseClient';

export const PROXIMITY_BLE_SERVICE_UUID = '12345678-1234-1234-1234-1234567890ab';
export const PROXIMITY_BLE_CHARACTERISTIC_UUID = '12345678-1234-1234-1234-1234567890AC';

export interface ProximityPairingSession {
  success: true;
  status: 'active';
  linkId: string;
  assignedName: string;
  label: string;
  entranceName: string;
  deviceName: string;
  controllerOnline: boolean;
  expiresAt: string;
  commandId: string | null;
  commandExpiresAt: string | null;
  pairingCode: string;
  bleName: string;
  serviceUuid: string;
  characteristicUuid: string;
}

export interface ProximityPairingPrepared {
  success: true;
  commandId: string;
  expiresAt: string;
  delivered: boolean;
  completed?: boolean;
  pairingCode: string;
  bleName: string;
  serviceUuid: string;
  characteristicUuid: string;
}

export interface ProximityPairingStatus {
  success: true;
  status: 'waiting' | 'paired' | 'failed';
  consumed?: boolean;
  commandId?: string;
  commandStatus?: string;
  delivered?: boolean;
  errorCode?: string | null;
  bleAddress?: string;
  proximityId?: string;
  assignedName?: string;
  credential?: {
    proximityId: string;
    bleAddress: string;
    label: string;
    assignedUserId: string | null;
    assignedName: string;
    entranceId: string;
    enabled: boolean;
  };
}

async function invokePairing<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('proximity-pairing', { body });
  if (error) {
    let detail = error.message || 'The pairing service is unavailable.';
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

export function loadProximityPairingSession(token: string): Promise<ProximityPairingSession> {
  return invokePairing<ProximityPairingSession>({ token, action: 'session' });
}

export function prepareProximityPairing(token: string): Promise<ProximityPairingPrepared> {
  return invokePairing<ProximityPairingPrepared>({ token, action: 'prepare' });
}

export function getProximityPairingStatus(
  token: string,
  commandId?: string,
): Promise<ProximityPairingStatus> {
  return invokePairing<ProximityPairingStatus>({
    token,
    action: 'status',
    ...(commandId ? { commandId } : {}),
  });
}
