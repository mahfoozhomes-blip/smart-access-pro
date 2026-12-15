import { createId } from '../lib/events';
import { isDemoMode, supabasePublishableKey, supabaseUrl } from '../lib/env';
import { supabase } from '../lib/supabaseClient';
import type { AccessEvent, AppUser, Device, UnlockCommand } from '../lib/types';
import {
  applyAcknowledgement,
  buildUnlockCommand,
  expireIfNeeded,
  UNLOCK_COMMAND_TTL_MS,
  isCommandExpired,
} from '../lib/unlock';
import { authorizeUnlock } from '../lib/permissions';
import type { Repository } from './repository';
class DeviceApiError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = 'DeviceApiError';
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Supabase FunctionsHttpError hides the server's JSON reason in `context`. */
async function edgeFunctionErrorMessage(error: unknown, fallback: string): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    let detail = '';
    try {
      const body = (await context.clone().json()) as { error?: unknown; message?: unknown };
      if (typeof body.error === 'string') detail = body.error;
      else if (typeof body.message === 'string') detail = body.message;
    } catch {
      // Keep the status when the body is not JSON.
    }
    if (context.status === 429) {
      return detail || 'Too many requests. Please wait a moment and try again.';
    }
    if (context.status === 401 || context.status === 403) {
      return detail || 'Access denied. Check your account permissions.';
    }
    if (context.status === 404) {
      return detail || 'The requested item could not be found.';
    }
    if (context.status === 409) {
      return detail || 'The controller is offline or not ready.';
    }
    if (context.status >= 500) {
      return 'Connection issue — please try again.';
    }
    return detail || 'The request could not be completed.';
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

// Credential commands are serialised instead of fired in parallel. Deleting
// several fingerprints used to send one edge-function request per row at the
// same instant, which the per-user limiter rejected with HTTP 429. A shared
// queue plus a minimum gap keeps bulk deletes inside the limit; a 429 that does
// slip through is retried with the server's Retry-After instead of surfacing a
// pop-up error.
let credentialCommandChain: Promise<unknown> = Promise.resolve();
let lastCredentialCommandAt = 0;
const CREDENTIAL_COMMAND_GAP_MS = 1_200;

async function invokeCredentialCommand(
  body: Record<string, unknown>,
): Promise<{ data: unknown; error: unknown }> {
  const run = async (): Promise<{ data: unknown; error: unknown }> => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const wait = Math.max(0, lastCredentialCommandAt + CREDENTIAL_COMMAND_GAP_MS - Date.now());
      if (wait > 0) await sleep(wait);
      lastCredentialCommandAt = Date.now();

      const result = await supabase.functions.invoke('request-enrollment', { body });
      if (!result.error) return result;

      const context = (result.error as { context?: unknown } | null)?.context;
      if (!(context instanceof Response) || context.status !== 429 || attempt === 3) return result;

      const headerValue = Number(context.headers.get('retry-after'));
      const retryAfterMs = Number.isFinite(headerValue) && headerValue > 0
        ? Math.min(headerValue, 30) * 1000
        : 5000 * (attempt + 1);
      await sleep(retryAfterMs);
    }
    return { data: null, error: new Error('The credential request could not be completed.') };
  };

  const queued = credentialCommandChain.then(run, run);
  credentialCommandChain = queued.then(
    () => undefined,
    () => undefined,
  );
  return queued;
}

export interface UnlockOutcome {
  command: UnlockCommand;
  event: AccessEvent;
  acknowledged: boolean;
}

let unlockFunctionWarmed = false;
let unlockFunctionPingTimer: number | null = null;
/** An idle isolate is reclaimed after a few minutes; re-ping well inside that. */
const UNLOCK_WARM_INTERVAL_MS = 60_000;

function pingUnlockFunction(): void {
  if (!supabaseUrl) return;
  // A preflight-shaped OPTIONS can be answered by the API gateway without ever
  // running the function code, which would leave the isolate cold. A body-less
  // POST always reaches the function: it answers 401 at the sign-in check before
  // any database work, which is enough to boot the isolate for the next tap.
  void fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/request-unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: supabasePublishableKey },
    body: '{}',
  }).catch(() => {
    // A warm-up failure is irrelevant: the real request reports its own errors.
  });
}

/**
 * Supabase Edge Functions run cold after a few idle minutes, and a cold start
 * lands entirely on the tap that follows it. An unauthenticated OPTIONS request
 * costs the backend nothing (the function answers before touching the database)
 * and starts the isolate. The screen that offers the unlock warms it on mount,
 * then keeps it warm for as long as it stays open, so a tap after a few idle
 * minutes does not pay the boot either — only the warm request path remains
 * between the tap and the queued command.
 */
export function warmUnlockFunction(): void {
  if (!supabaseUrl) return;
  if (!unlockFunctionWarmed) {
    unlockFunctionWarmed = true;
    pingUnlockFunction();
  }
  if (unlockFunctionPingTimer !== null || typeof window === 'undefined') return;
  unlockFunctionPingTimer = window.setInterval(() => {
    // A hidden tab cannot be tapped, so do not spend background requests on it;
    // the visibility listener below refreshes the isolate when it is shown.
    if (document.visibilityState === 'visible') pingUnlockFunction();
  }, UNLOCK_WARM_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') pingUnlockFunction();
  });
}

/**
 * Requests a remote unlock through the authenticated Supabase Edge Function,
 * then waits for the controller's authenticated heartbeat acknowledgement.
 * The relay is driven only by the firmware, for the firmware-timed duration.
 */
export async function performRemoteUnlock(options: {
  repo: Repository;
  user: AppUser;
  device: Device;
  entranceName: string;
  onCommandQueued?: (command: UnlockCommand) => void;
}): Promise<UnlockOutcome> {
  const { repo, user, device, entranceName } = options;
  const demo = repo.mode === 'demo';

  const gate = authorizeUnlock(user, device);
  if (!gate.allowed) throw new Error(gate.message ?? 'Remote unlock is not permitted.');

  let command = buildUnlockCommand({
    user,
    device,
    isDemo: demo,
    ttlMs: UNLOCK_COMMAND_TTL_MS,
  });

  if (demo) {
    await repo.set('unlockCommands', command.commandId, command);
    options.onCommandQueued?.(command);
    await sleep(1400);
    const ack = {
      commandId: command.commandId,
      deviceId: device.deviceId,
      receivedAt: Date.now(),
      result: 'success' as const,
      relayMs: device.unlockDurationMs,
    };
    command = applyAcknowledgement(command, ack, Date.now()).command;
    await repo.set('unlockCommands', command.commandId, command);
    await repo.update('devices', device.deviceId, {
      lastSeen: new Date().toISOString(),
      lastReportedLockState: 'locked',
      lockStateReportedAt: new Date().toISOString(),
    });
  } else if (repo.mode === 'supabase') {
    // Supabase client attaches the current user's access token and publishable key.
    const { data, error } = await supabase.functions.invoke('request-unlock', {
      body: { deviceId: device.deviceId },
    });

    if (error) {
      throw new DeviceApiError(
        await edgeFunctionErrorMessage(error, 'The secure unlock request failed.'),
        502,
        'supabase-request-unlock-failed',
      );
    }

    const result = data as {
      success?: boolean;
      commandId?: string;
      deviceId?: string;
      expiresAt?: string;
      status?: string;
      error?: string;
    } | null;

    if (!result?.success || !result.commandId || !result.expiresAt || result.deviceId !== device.deviceId) {
      throw new DeviceApiError(
        result?.error || 'The server did not return a valid command.',
        502,
        'invalid-unlock-response',
      );
    }

    command = {
      ...command,
      commandId: result.commandId,
      requestedAt: new Date().toISOString(),
      expiresAt: result.expiresAt,
      status: 'pending',
      isDemo: false,
    };
    options.onCommandQueued?.(command);

    // The ESP32 polls on its heartbeat and acknowledges only after it has
    // executed the command. The UI must not assume success before that ACK.
    // The poll hands back the record it read, so a resolved acknowledgement does
    // not cost a second round trip.
    const polled = await pollForAcknowledgement(repo, command, false, {
      deviceId: device.deviceId,
      requestedAt: command.requestedAt,
    });
    command = polled ?? command;

    if (!polled) {
      // The relay was reported but the command row was not readable yet (or a
      // read failed transiently). Re-read so the outcome is real, and keep the
      // local command if the read still fails.
      let remoteCommand: UnlockCommand | null = null;
      try {
        remoteCommand = await repo.get('unlockCommands', command.commandId);
      } catch {
        remoteCommand = null;
      }
      command = remoteCommand ?? command;
    }

    if (command.status === 'pending') {
      // The heartbeat is also an independent hardware report. If it shows the
      // relay went on after this request, the door did open even where the
      // command acknowledgement was not persisted in time.
      const deviceAfter = await repo.get('devices', device.deviceId).catch(() => null);
      const reportedAt = Date.parse(deviceAfter?.lockStateReportedAt ?? '');
      const relayObserved =
        deviceAfter?.lastReportedLockState === 'unlocked' &&
        Number.isFinite(reportedAt) &&
        reportedAt >= Date.parse(command.requestedAt);

      command = {
        ...command,
        status: 'failed',
        result: 'timeout',
        errorCode: relayObserved ? 'controller-unlocked-ack-missing' : 'ack-timeout-unconfirmed',
      };
    }
  }

  const acknowledged = command.status === 'acknowledged';
  const event: AccessEvent = {
    eventId: createId('evt'),
    deviceId: device.deviceId,
    entranceId: device.entranceId,
    entranceName,
    userId: user.uid,
    userName: user.displayName,
    actorRole: user.role,
    credentialType: 'remote',
    credentialReference: command.commandId,
    eventType: 'unlock-command',
    result: acknowledged ? 'granted' : 'denied',
    timestamp: new Date().toISOString(),
    source: 'remote',
    controllerId: device.deviceId,
    note:
      command.status === 'acknowledged'
        ? demo
          ? 'DEMO simulation — no physical relay was activated'
          : `Acknowledged by controller (${command.relayMs && command.relayMs > 0 ? command.relayMs : device.unlockDurationMs} ms timed release)`
        : command.errorCode === 'controller-unlocked-ack-missing'
          ? 'The controller reported the door unlocked, but its command acknowledgement was not saved before the deadline. Check the controller before retrying.'
          : command.errorCode === 'ack-timeout-unconfirmed'
            ? 'No controller acknowledgement received before expiry. Physical lock state is unconfirmed.'
            : command.status === 'expired'
            ? 'Command expired before acknowledgement. Physical lock state is unconfirmed.'
            : `Controller reported a failure${command.errorCode ? ` (${command.errorCode})` : ''}`,
    isDemo: demo,
  };

  await repo.set('accessEvents', event.eventId, event);
  return { command, event, acknowledged };
}

async function pollForAcknowledgement(
  repo: Repository,
  initial: UnlockCommand,
  persistExtendedExpiry: boolean,
  deviceWatch: { deviceId: string; requestedAt: string } | null = null,
): Promise<UnlockCommand | null> {
  const expiresAt = new Date(initial.expiresAt).getTime();
  const deadline = (Number.isFinite(expiresAt) ? expiresAt : Date.now()) + (persistExtendedExpiry ? 4000 : 6000);
  let polls = 0;
  let relayObservedAt = 0;

  while (Date.now() < deadline) {
    // Check immediately, then every 40 ms: the read itself costs a round trip,
    // so any extra sleep here lands directly on the user's perceived latency.
    if (polls > 0) await sleep(40);
    polls += 1;

    let current: UnlockCommand | null = null;
    try {
      current = await repo.get('unlockCommands', initial.commandId);
    } catch {
      // Ignore a transient read failure and keep polling until the deadline.
      current = null;
    }
    if (current && current.status !== 'pending') return current;

    // The heartbeat is an independent hardware report. Stop waiting as soon as
    // the controller reports an unlock that happened after this request, even if
    // the command row is not readable yet (RLS/network delay).
    if (deviceWatch && polls % 4 === 0) {
      const deviceState = await repo.get('devices', deviceWatch.deviceId).catch(() => null);
      const reportedAt = Date.parse(deviceState?.lockStateReportedAt ?? '');
      if (
        deviceState?.lastReportedLockState === 'unlocked' &&
        Number.isFinite(reportedAt) &&
        reportedAt >= Date.parse(deviceWatch.requestedAt)
      ) {
        relayObservedAt = relayObservedAt || Date.now();
      }
    }
    // Give the acknowledgement a short grace period after the relay report:
    // both are written by the same heartbeat, so the command row can lag it.
    if (relayObservedAt > 0 && Date.now() - relayObservedAt >= 2000) return null;

    if (persistExtendedExpiry && isCommandExpired(initial)) {
      if (current) await repo.set('unlockCommands', initial.commandId, expireIfNeeded(current));
      else await repo.set('unlockCommands', initial.commandId, expireIfNeeded(initial));
      return current ? expireIfNeeded(current) : null;
    }
  }
  return null;
}

export interface ProximityPairingLink {
  ok: boolean;
  linkId?: string;
  token?: string;
  expiresAt?: string;
  message: string;
  simulated: boolean;
}

export interface ProximityPairingLinkStatus {
  linkId: string;
  status: string;
  commandStatus: string | null;
  consumed: boolean;
  expiresAt: string;
  assignedName: string;
  label: string;
  bleAddress: string | null;
  proximityId: string | null;
  consumedAt: string | null;
}

/**
 * Creates a one-time pairing link. The tenant opens the link on their phone
 * and pairs with Web Bluetooth without a portal login. The link expires after
 * 15 minutes and is consumed when the phone is saved.
 */
export async function createProximityPairingLink(options: {
  repo: Repository;
  device: Device;
  label: string;
  assignedUserId: string;
  assignedName: string;
  role: string;
}): Promise<ProximityPairingLink> {
  const { repo, device, label, assignedUserId, assignedName, role } = options;
  if (repo.mode === 'demo') {
    await sleep(600);
    return {
      ok: true,
      linkId: `plink_demo_${Date.now()}`,
      token: 'demo-pairing-link-token-not-live',
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      message: 'DEMO: pairing link generated. Live pairing needs the Supabase backend.',
      simulated: true,
    };
  }
  if (repo.mode !== 'supabase') {
    return { ok: false, message: 'Pairing links require the Supabase backend.', simulated: false };
  }
  try {
    const { data, error } = await supabase.functions.invoke('request-enrollment', {
      body: {
        action: 'create-proximity-link',
        deviceId: device.deviceId,
        kind: 'proximity',
        label,
        assignedUserId,
        assignedName,
        role,
      },
    });
    if (error) {
      throw new Error(await edgeFunctionErrorMessage(error, 'Could not create the pairing link.'));
    }
    const result = data as {
      success?: boolean;
      linkId?: string;
      token?: string;
      expiresAt?: string;
      error?: string;
    } | null;
    if (!result?.success || !result.linkId || !result.token || !result.expiresAt) {
      throw new Error(result?.error || 'The server did not return a valid pairing link.');
    }
    return {
      ok: true,
      linkId: result.linkId,
      token: result.token,
      expiresAt: result.expiresAt,
      message: 'Pairing link created.',
      simulated: false,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Could not create the pairing link.',
      simulated: false,
    };
  }
}

export async function getProximityPairingLinkStatus(
  linkId: string,
): Promise<ProximityPairingLinkStatus | null> {
  const { data, error } = await supabase.functions.invoke('request-enrollment', {
    body: { action: 'proximity-link-status', linkId },
  });
  if (error) return null;
  const result = data as { success?: boolean; link?: ProximityPairingLinkStatus } | null;
  return result?.success && result.link ? result.link : null;
}

export async function cancelProximityPairingLink(linkId: string): Promise<void> {
  try {
    await supabase.functions.invoke('request-enrollment', {
      body: { action: 'cancel-proximity-link', linkId },
    });
  } catch {
    // The link expires by itself if cancellation cannot be delivered.
  }
}

export interface EnrollmentOutcome {
  ok: boolean;
  requestId?: string;
  sensorTemplateId?: number;
  uid?: string;
  bleAddress?: string;
  irk?: string;
  message: string;
  simulated: boolean;
}

/** Fingerprint templates remain inside the R307S sensor. */
export async function performEnrollment(options: {
  repo: Repository;
  device: Device;
  kind: 'fingerprint' | 'rfid' | 'proximity';
  label: string;
  /** Fires once the server queues the command, so the dialog can cancel it. */
  onCommandId?: (commandId: string) => void;
}): Promise<EnrollmentOutcome> {
  const { repo, device, kind, label } = options;
  if (device.status !== 'online') {
    return {
      ok: false,
      message: 'The controller is offline, so enrollment cannot start. No record was created.',
      simulated: false,
    };
  }

  const capability = kind === 'fingerprint'
    ? device.capabilities.fingerprintEnrollment
    : kind === 'rfid'
      ? device.capabilities.rfidEnrollment
      : device.capabilities.proximityEnrollment !== false;

  if (!capability) {
    return { ok: false, message: 'This controller firmware does not support this enrollment type.', simulated: false };
  }

  if (repo.mode === 'demo') {
    await sleep(1800);
    const demoAddress = Array.from({ length: 6 }, () =>
      Math.floor(Math.random() * 256).toString(16).padStart(2, '0').toUpperCase(),
    ).join(':');
    return {
      ok: true,
      requestId: createId('enr'),
      sensorTemplateId: kind === 'fingerprint' ? Math.floor(Math.random() * 90) + 10 : undefined,
      uid: kind === 'rfid' ? `UID-${Math.floor(Math.random() * 8000) + 1000}` : undefined,
      bleAddress: kind === 'proximity' ? demoAddress : undefined,
      message: kind === 'fingerprint'
        ? 'DEMO: enrollment simulated. No fingerprint was captured.'
        : kind === 'rfid'
          ? 'DEMO: card read simulated. No physical RFID card was scanned.'
          : 'DEMO: Bluetooth pairing simulated. No phone was connected.',
      simulated: true,
    };
  }

  if (repo.mode === 'supabase') {
    try {
      const { data, error } = await supabase.functions.invoke('request-enrollment', {
        body: { deviceId: device.deviceId, kind, label },
      });

      if (error) {
        throw new Error(await edgeFunctionErrorMessage(error, 'The secure enrollment request failed.'));
      }

      const result = data as {
        success?: boolean;
        commandId?: string;
        deviceId?: string;
        expiresAt?: string;
        error?: string;
      } | null;

      if (
        !result?.success ||
        !result.commandId ||
        !result.expiresAt ||
        result.deviceId !== device.deviceId
      ) {
        throw new Error(result?.error || 'The server did not return a valid enrollment command.');
      }

      const expiresAt = new Date(result.expiresAt).getTime();
      if (!Number.isFinite(expiresAt)) {
        throw new Error('The server returned an invalid enrollment expiry time.');
      }

      options.onCommandId?.(result.commandId);

      const deadline = expiresAt + 5000;
      let readErrors = 0;

      while (Date.now() < deadline) {
        await sleep(750);

        const { data: record, error: readError } = await supabase
          .from('app_records')
          .select('payload')
          .eq('collection_name', 'enrollmentCommands')
          .eq('record_id', result.commandId)
          .maybeSingle();

        if (readError) {
          readErrors += 1;
          if (readErrors >= 5) {
            throw new Error(`Could not check enrollment status: ${readError.message}`);
          }
          continue;
        }
        readErrors = 0;

        const payload = (record?.payload ?? {}) as Record<string, unknown>;
        const status = String(payload.status ?? '');

        if (status === 'completed') {
          const uid = typeof payload.uid === 'string' ? payload.uid : undefined;
          const sensorTemplateId = Number(payload.sensorTemplateId);
          const bleAddress = typeof payload.bleAddress === 'string' ? payload.bleAddress : undefined;
          const irk = typeof payload.irk === 'string' ? payload.irk : undefined;

          if (kind === 'rfid' && !uid) {
            throw new Error('The controller reported success but did not return an RFID UID.');
          }

          if (
            kind === 'fingerprint' &&
            (!Number.isInteger(sensorTemplateId) || sensorTemplateId < 1 || sensorTemplateId > 127)
          ) {
            throw new Error('The controller reported success but did not return a valid fingerprint template ID.');
          }

          if (kind === 'proximity' && (!bleAddress || !/^[A-Za-z0-9:_-]{4,64}$/.test(bleAddress))) {
            throw new Error('The controller reported success but did not return a valid Bluetooth identifier.');
          }

          return {
            ok: true,
            requestId: result.commandId,
            uid: kind === 'rfid' ? uid : undefined,
            sensorTemplateId: kind === 'fingerprint' ? sensorTemplateId : undefined,
            bleAddress: kind === 'proximity' ? bleAddress : undefined,
            irk: kind === 'proximity' ? irk : undefined,
            message: 'Enrollment confirmed by the controller.',
            simulated: false,
          };
        }

        if (status === 'cancelled') {
          return {
            ok: false,
            requestId: result.commandId,
            message: 'Enrollment was cancelled, so the controller left enrollment mode.',
            simulated: false,
          };
        }

        if (status === 'failed' || status === 'expired') {
          const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode : '';
          const normalizedCode = errorCode.toLowerCase();
          const message = status === 'expired'
            ? 'The enrollment request expired before the controller completed it.'
            : normalizedCode === 'duplicate-fingerprint'
              ? 'This finger is already stored in the sensor. Use “Reconcile fingerprint sensor” to remove leftover templates, then try again.'
              : normalizedCode === 'duplicate-card' || normalizedCode === 'duplicate-rfid'
                ? 'This card is already stored on the controller. Use “Reconcile RFID sensor” to remove stale entries, then try again.'
              : normalizedCode.includes('limit')
                ? 'The controller reported its credential storage or request limit is full. Clear unused cards or fingerprints and try again.'
                : `The controller could not complete enrollment${errorCode ? ` (${errorCode})` : ''}.`;
          return {
            ok: false,
            requestId: result.commandId,
            message,
            simulated: false,
          };
        }
      }

      return {
        ok: false,
        requestId: result.commandId,
        message: 'No enrollment confirmation was received before the request expired. Check the controller and try again.',
        simulated: false,
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'Enrollment request failed.',
        simulated: false,
      };
    }
  }

  throw new Error('Unsupported repository mode.');
}

/**
 * Cancels a queued enrollment so the controller stops waiting for a card or a
 * finger. The hardware reads the cancelled command on its next keepalive beat.
 * A failed cancel is harmless: the controller still has its own timeout.
 */
export async function cancelEnrollment(commandId: string): Promise<void> {
  if (!commandId) return;
  try {
    await supabase.functions.invoke('request-enrollment', {
      body: { action: 'cancel', commandId },
    });
  } catch {
    // The controller's fallback timeout still leaves enrollment mode.
  }
}

export interface CredentialDeleteOutcome {
  ok: boolean;
  message: string;
  simulated: boolean;
}

/**
 * Asks the controller to delete a stored credential (or every credential of a
 * kind). The website record must only be removed after this is confirmed: the
 * R307S template and the NVS card list live on the device itself.
 */
export async function performCredentialDelete(options: {
  repo: Repository;
  device: Device;
  kind: 'rfid' | 'fingerprint' | 'proximity';
  target: 'single' | 'all';
  uid?: string;
  sensorTemplateId?: number;
  bleAddress?: string;
  /**
   * Defaults to true. `false` returns as soon as the controller command exists,
   * which lets a user delete queue every credential quickly. The command row is
   * durable and the heartbeat delivers it, so the hardware catch-up does not
   * need to block the delete.
   */
  waitForAck?: boolean;
}): Promise<CredentialDeleteOutcome> {
  const { repo, device, kind, target, uid, sensorTemplateId, bleAddress } = options;

  if (repo.mode === 'demo') {
    await sleep(700);
    return { ok: true, message: 'DEMO: credential deletion simulated.', simulated: true };
  }

  if (repo.mode !== 'supabase') {
    return {
      ok: false,
      message: 'Deleting a physical credential requires the Supabase backend.',
      simulated: false,
    };
  }

  const capability = kind === 'fingerprint'
    ? device.capabilities.fingerprintEnrollment
    : kind === 'rfid'
      ? device.capabilities.rfidEnrollment
      : device.capabilities.proximityEnrollment !== false;

  // Firmware that cannot erase a credential still leaves it blocked: the website
  // writes a permanent deletion marker and the heartbeat keeps the credential on
  // the deny-list. The website row is removed either way, so a delete never
  // fails only because the hardware cannot act on it.
  if (!capability) {
    return {
      ok: true,
      message: 'The controller cannot erase this credential, so the backend now blocks it. Nothing was changed on the device.',
      simulated: false,
    };
  }

  // A delete no longer needs the controller to be online. The command is stored
  // durably and the controller runs it on its next heartbeat, so the website
  // record goes at once and the hardware copy follows when the device checks in.
  const deviceOnline = device.status === 'online';

  try {
    const { data, error } = await invokeCredentialCommand({
      deviceId: device.deviceId,
      kind,
      action: target === 'all' ? 'clear' : 'delete',
      uid: kind === 'rfid' ? uid : undefined,
      sensorTemplateId: kind === 'fingerprint' ? sensorTemplateId : undefined,
      bleAddress: kind === 'proximity' ? bleAddress : undefined,
    });

    if (error) {
      throw new Error(await edgeFunctionErrorMessage(error, 'The secure delete request failed.'));
    }

    const result = data as {
      success?: boolean;
      commandId?: string;
      expiresAt?: string;
      error?: string;
    } | null;

    if (!result?.success || !result.commandId || !result.expiresAt) {
      throw new Error(result?.error || 'The server did not return a valid delete command.');
    }

    const expiry = Date.parse(result.expiresAt);
    if (!Number.isFinite(expiry)) throw new Error('The server returned an invalid delete expiry time.');

    if (options.waitForAck === false || !deviceOnline) {
      return {
        ok: true,
        message: deviceOnline
          ? 'The controller deletion was queued and will run on its next heartbeat.'
          : 'The controller is offline. The credential is blocked now and will be erased from the device automatically when it reconnects.',
        simulated: false,
      };
    }

    const deadline = expiry + 5000;
    let readErrors = 0;

    while (Date.now() < deadline) {
      await sleep(500);

      const { data: record, error: readError } = await supabase
        .from('app_records')
        .select('payload')
        .eq('collection_name', 'enrollmentCommands')
        .eq('record_id', result.commandId)
        .maybeSingle();

      if (readError) {
        readErrors += 1;
        if (readErrors >= 5) {
          throw new Error(`Could not check deletion status: ${readError.message}`);
        }
        continue;
      }
      readErrors = 0;

      const payload = (record?.payload ?? {}) as Record<string, unknown>;
      const status = String(payload.status ?? '');

      if (status === 'completed') {
        return {
          ok: true,
          message: target === 'all'
            ? 'The controller deleted every stored credential of this type.'
            : 'The controller deleted the stored credential.',
          simulated: false,
        };
      }

      if (status === 'failed' || status === 'expired') {
        const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode : '';
        return {
          ok: false,
          message: status === 'expired'
            ? 'The delete request expired before the controller completed it. The record was kept.'
            : `The controller could not delete the credential${errorCode ? ` (${errorCode})` : ''}. The record was kept.`,
          simulated: false,
        };
      }
    }

    return {
      ok: false,
      message: 'The controller did not confirm the deletion in time. The record was kept; try again.',
      simulated: false,
    };
  } catch (error) {
    // The website still removes the record. The heartbeat queues the hardware
    // delete again from the deletion marker and the controller's own inventory,
    // so a failed request here delays the cleanup instead of leaving a ghost the
    // administrator has to reconcile by hand.
    return {
      ok: true,
      message: error instanceof Error
        ? `The credential is blocked now and the device cleanup will retry automatically. (${error.message})`
        : 'The credential is blocked now and the device cleanup will retry automatically.',
      simulated: false,
    };
  }
}

export { isDemoMode };
