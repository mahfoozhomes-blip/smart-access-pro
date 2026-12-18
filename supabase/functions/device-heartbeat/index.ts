import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.49.1";
import {
  cancelStaleProximityDeleteCommands,
  repairProximityCredentialsFromInventory,
} from "./proximityRepair.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-device-token, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * Runs housekeeping after the response is sent. The edge runtime keeps the
 * isolate alive for this promise, so the work still completes without making
 * the controller wait for it before it receives its command.
 */
function runAfterReply(job: Promise<unknown>): void {
  const runtime = (globalThis as {
    EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void };
  }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(job);
  else void job;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function getSecretKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const keys = JSON.parse(raw);
      if (typeof keys.default === "string") return keys.default;
    } catch {
      console.error("Invalid SUPABASE_SECRET_KEYS environment variable.");
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{3,80}$/.test(value);
}

// Postgres uuid columns reject any other string with 22P02. Credential
// assignees can legitimately be tenancy ids (ten_...), which must never be
// sent to a uuid column such as profiles.id.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

// True only while the assignee still exists as an account or a tenancy. A
// deleted person must never receive a new or repaired credential.
async function assigneeRecordExists(admin: AdminClient, id: string): Promise<boolean> {
  if (!id) return true;
  if (isUuid(id)) {
    const { data, error } = await admin
      .from("profiles")
      .select("id")
      .eq("id", id)
      .maybeSingle();
    if (!error && data) return true;
  }
  const { data, error } = await admin
    .from("app_records")
    .select("record_id")
    .eq("collection_name", "tenants")
    .eq("record_id", id)
    .maybeSingle();
  return !error && !!data;
}

async function readProximityTombstone(
  admin: AdminClient,
  entranceId: string,
  normalizedId: string,
): Promise<{ tombstoned: boolean; updatedAtMs: number }> {
  if (!entranceId || normalizedId.length < 4) return { tombstoned: false, updatedAtMs: 0 };
  const { data, error } = await admin
    .from("app_records")
    .select("payload,updated_at")
    .eq("collection_name", "entrances")
    .eq("record_id", entranceId)
    .maybeSingle();
  if (error || !data) return { tombstoned: true, updatedAtMs: 0 };
  const payload = (data.payload ?? {}) as Record<string, unknown>;
  const deleted = Array.isArray(payload.deletedProximityIds)
    ? payload.deletedProximityIds.map((value: unknown) => normalizeBleId(value))
    : [];
  const updatedAtMs = Date.parse(String((data as { updated_at?: unknown }).updated_at ?? ""));
  return {
    tombstoned: deleted.includes(normalizedId),
    updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
  };
}

// Labels produced by the controller inventory import. A row with one of these
// loses against a row an administrator named.
const CARD_AUTO_LABEL = /^Controller card\b/i;
const FINGERPRINT_AUTO_LABEL = /^Fingerprint \d+$/i;
// Old controller-inventory imports created placeholder phones like
// "Bluetooth Phone 0B5C". They are never real enrolments and must be removed.
const PROXIMITY_AUTO_LABEL = /^Bluetooth Phone\b/i;
// Pairing window on the controller. The command lives longer only so the
// acknowledgement can still arrive after the window closes.
const PROXIMITY_PAIR_WINDOW_MS = 90_000;

/**
 * True for a row the controller inventory import created (a placeholder label,
 * nobody assigned, no category). Such a row must never be allowed to lift a
 * permanent-deletion marker: it is exactly what a stale inventory report
 * re-creates after a user delete, and treating it as a deliberate re-add
 * resurrected the ghost the administrator had just removed.
 */
function looksControllerImported(
  payload: Record<string, unknown>,
  autoLabel: RegExp,
): boolean {
  if (payload.assignedUserId) return false;
  const role = String(payload.role ?? "unknown").toLowerCase();
  if (role !== "unknown") return false;
  return autoLabel.test(String(payload.label ?? "").trim());
}

const isActiveStatus = (value: unknown): boolean => {
  const status = String(value ?? 'active').trim().toLowerCase();
  return status === '' || status === 'active' || status === 'enabled' || status === 'approved';
};

/**
 * The tenancy access-window policy, mirrored from request-unlock. A credential
 * is allowed only while the tenancy it belongs to is active and inside its
 * configured start/end window, so an expired person is denied even when the
 * controller still has their card UID or fingerprint template cached.
 */
function tenantAccessOpen(
  payload: Record<string, unknown> | null | undefined,
  now = Date.now(),
): boolean {
  if (!payload) return false;
  if (!isActiveStatus(payload.status)) return false;
  const validFrom = Date.parse(String(payload.validFrom ?? ''));
  if (Number.isFinite(validFrom) && validFrom > now + 60_000) return false;
  if (payload.noExpiry === true) return true;
  const validUntil = Date.parse(String(payload.validUntil ?? ''));
  return !Number.isFinite(validUntil) || validUntil > now;
}

/**
 * Re-checks a queued remote-unlock request at delivery time. The command only
 * lives for a few seconds, so this closes the gap where it was queued just
 * before the requester's access period ended. Share-key commands were already
 * authorized by tenant-link and carry no profile id.
 */
async function unlockRequesterAllowed(
  admin: SupabaseClient,
  requesterId: string,
): Promise<boolean> {
  if (!requesterId || requesterId.startsWith('link:')) return true;
  // requestedBy is normally a profile uuid, but an old or malformed command
  // can carry a tenancy id. Never pass that into profiles.id (uuid).
  if (!isUuid(requesterId)) return false;
  const { data: profile, error } = await admin
    .from('profiles')
    .select('id,status,tenant_id')
    .eq('id', requesterId)
    .maybeSingle();
  if (error) {
    console.error('Unlock requester lookup failed:', error);
    return false;
  }
  if (!profile || !isActiveStatus(profile.status)) return false;
  const tenantId = String(profile.tenant_id ?? '');
  if (!tenantId) return true;
  const { data: tenantRecord, error: tenantError } = await admin
    .from('app_records')
    .select('payload')
    .eq('collection_name', 'tenants')
    .eq('record_id', tenantId)
    .maybeSingle();
  if (tenantError) {
    console.error('Unlock requester tenancy lookup failed:', tenantError);
    return false;
  }
  return tenantAccessOpen((tenantRecord?.payload ?? null) as Record<string, unknown> | null);
}

const ROLE_TITLES: Record<string, string> = {
  owner: "Owner",
  parent: "Family",
  tenant: "Tenant",
  guest: "Guest",
};

/** "Tenant Nadir" — the custom label plus the credential category. */
function credentialDisplayName(
  payload: Record<string, unknown>,
  autoLabel: RegExp,
): string {
  const rawLabel = typeof payload.label === "string" ? payload.label.trim() : "";
  const label = rawLabel && !autoLabel.test(rawLabel) ? rawLabel : "";
  const assignedName = typeof payload.assignedName === "string" &&
      payload.assignedName !== "Unassigned"
    ? payload.assignedName.trim()
    : "";
  const name = label || assignedName || rawLabel;
  const title = ROLE_TITLES[String(payload.role ?? "").toLowerCase()];
  if (!name || !title) return name;
  return name.toLowerCase().startsWith(`${title.toLowerCase()} `) ? name : `${title} ${name}`;
}

function normalizeCredentialUid(value: unknown): string {
  const uid = String(value ?? "").toUpperCase().replace(/[^0-9A-F]/g, "");
  return uid.length >= 4 && uid.length <= 20 && uid.length % 2 === 0 ? uid : "";
}

// BLE identifiers can be a MAC address, an identity address or an IRK handle.
// Keep the same form on the controller and the website so they compare equal.
function normalizeBleId(value: unknown): string {
  return String(value ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 64);
}

type ParsedAccessEvent = {
  eventId: string;
  credentialType: "rfid" | "fingerprint" | "proximity" | "exit";
  credentialReference: string;
  result: "granted" | "denied";
  timestamp: string;
};

// Firmware versions name the GPIO 3 switch differently. Accept every common
// label instead of assuming one fixed vocabulary.
const EXIT_TYPE_NAMES = new Set([
  "exit",
  "exit-button",
  "exit_button",
  "exitbutton",
  "exit button",
  "exit-switch",
  "exit_switch",
  "exit switch",
  "exit-trigger",
  "exit_trigger",
  "push-exit",
  "push_exit",
  "push-button",
  "push_button",
  "pushbutton",
  "button",
  "gpio3",
  "gpio-3",
  "gpio_3",
  "gpio 3",
  "rex",
  "request-to-exit",
  "request_to_exit",
  "egress",
  "switch",
]);

const EXIT_KEY = /exit|egress|rex|request[_-]?to[_-]?exit|gpio[_-]?3|push[_-]?(exit|button)/i;

const GRANTED_RESULTS = new Set([
  "granted",
  "grant",
  "allowed",
  "allow",
  "success",
  "succeeded",
  "ok",
  "unlocked",
  "unlock",
  "open",
  "opened",
  "true",
]);
const DENIED_RESULTS = new Set([
  "denied",
  "deny",
  "rejected",
  "reject",
  "failed",
  "failure",
  "fail",
  "refused",
  "locked",
  "false",
]);

function readResult(value: unknown, fallbackForExit: boolean): "granted" | "denied" | null {
  if (value === true) return "granted";
  if (value === false) return "denied";
  const text = String(value ?? "").trim().toLowerCase();
  if (GRANTED_RESULTS.has(text)) return "granted";
  if (DENIED_RESULTS.has(text)) return "denied";
  return fallbackForExit ? "granted" : null;
}

function readAccessEvents(value: unknown, deviceId: string): ParsedAccessEvent[] {
  if (!Array.isArray(value)) return [];

  const events: ParsedAccessEvent[] = [];

  for (const item of value.slice(0, 24)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;

    const rawType = String(
      raw.credentialType ?? raw.trigger ?? raw.type ?? raw.kind ?? raw.event ?? raw.method ?? "",
    ).trim().toLowerCase();
    const credentialType: "rfid" | "fingerprint" | "proximity" | "exit" | null = rawType === "rfid"
      ? "rfid"
      : rawType === "fingerprint" || rawType === "finger"
        ? "fingerprint"
        : rawType === "proximity" || rawType === "ble" || rawType === "bluetooth"
          ? "proximity"
          : EXIT_TYPE_NAMES.has(rawType) || EXIT_KEY.test(rawType)
            ? "exit"
            : null;
    if (!credentialType) continue;

    const parsed = Date.parse(String(raw.timestamp ?? raw.occurredAt ?? raw.time ?? raw.at ?? ""));
    const occurredAt = Number.isFinite(parsed) ? parsed : Date.now();
    const timestamp = new Date(occurredAt).toISOString();

    // Firmware may omit an event ID for a hardware trigger. Build a stable one
    // from the device and timestamp so a retried heartbeat cannot duplicate it.
    // A missing timestamp is bucketed so one press is still logged exactly once.
    const providedId = String(raw.eventId ?? "");
    const stamp = Number.isFinite(parsed) ? occurredAt : Math.floor(occurredAt / 15_000) * 15_000;
    const fallbackId = `evt_${credentialType}_${deviceId.replace(/[^a-zA-Z0-9]/g, "")}_${stamp}`;
    const eventId = /^[a-zA-Z0-9_-]{8,120}$/.test(providedId) ? providedId : fallbackId.slice(0, 120);

    const result = readResult(
      raw.result ?? raw.status ?? raw.decision ?? raw.outcome ?? raw.granted,
      credentialType === "exit",
    );
    if (!result) continue;

    const credentialReference = credentialType === "exit"
      ? "gpio-3"
      : String(
        raw.credentialReference ??
          raw.uid ??
          raw.cardUid ??
          raw.sensorTemplateId ??
          raw.bleAddress ??
          raw.address ??
          "unknown"
      ).slice(0, 40);

    events.push({ eventId, credentialType, credentialReference, result, timestamp });
  }

  return events;
}

/**
 * A push exit switch releases the relay without a credential, and firmware
 * versions disagree on where to report it: some append an `exit` entry to
 * `accessEvents`, others send a top-level flag or a named trigger. Read all of
 * them so a physical exit press is never missing from the access log.
 */
function readExitTrigger(body: Record<string, unknown>, deviceId: string): ParsedAccessEvent[] {
  const objectValue = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;

  const truthy = (value: unknown): boolean => {
    if (value === true || value === 1) return true;
    if (typeof value === "string") {
      return /^(true|yes|on|pressed|active|triggered|open|opened|1)$/i.test(value.trim());
    }
    const detail = objectValue(value);
    return Boolean(
      detail &&
        detail.pressed !== false &&
        (detail.pressed === true || detail.active === true || detail.triggered === true),
    );
  };

  const details: Record<string, unknown>[] = [];
  for (const value of [
    body.exit,
    body.exitButton,
    body.exitSwitch,
    body.pushExit,
    body.exitEvent,
    body.exitTrigger,
    body.rex,
    body.egress,
  ]) {
    const detail = objectValue(value);
    if (detail && detail.pressed !== false) details.push(detail);
  }

  const batched = Array.isArray(body.exitEvents)
    ? body.exitEvents
    : Array.isArray(body.exitPresses)
      ? body.exitPresses
      : [];
  for (const item of batched.slice(0, 12)) {
    const detail = objectValue(item);
    if (detail) details.push(detail);
  }

  const aliases = new Set([
    "exit",
    "exit-button",
    "exit_button",
    "exitbutton",
    "exit-trigger",
    "exit_trigger",
    "gpio3",
    "gpio-3",
    "gpio_3",
    "rex",
    "egress",
    "request-to-exit",
    "request_to_exit",
    "push-button",
    "push_button",
    "pushbutton",
    "button",
    "switch",
  ]);
  const namedTrigger = [
    body.trigger,
    body.lastTrigger,
    body.button,
    body.eventType,
    body.event,
    body.action,
    body.reason,
  ].some((value) => aliases.has(String(value ?? "").trim().toLowerCase()));

  // Accept any top-level key that names the exit line, GPIO 3, egress or a
  // request-to-exit when it carries a press flag or a positive press count.
  const counted = [body.exitCount, body.exitPresses, body.pressCount, body.exitTriggerCount]
    .some((value) => {
      const count = Number(value);
      return Number.isFinite(count) && count > 0;
    });
  // Keys already read above must not add the same press a second time.
  const consumedKeys = new Set([
    "exit",
    "exitButton",
    "exitSwitch",
    "pushExit",
    "exitEvent",
    "exitTrigger",
    "rex",
    "egress",
    "exitEvents",
    "exitPresses",
  ]);
  for (const [key, value] of Object.entries(body)) {
    if (!EXIT_KEY.test(key) || key === "accessEvents") continue;
    const detail = objectValue(value);
    // A detail object was already collected above; a boolean/string flag on the
    // same key has not been and still means a press.
    if (consumedKeys.has(key) && detail) continue;
    if (truthy(value)) details.push(detail ?? {});
  }

  if (details.length === 0 && !namedTrigger && !counted) return [];
  // A named trigger or a press counter is itself a press even when the firmware
  // sends no detail object. Without this an `exit: true` / `trigger: "gpio-3"`
  // heartbeat was accepted and then silently mapped to zero events.
  if (details.length === 0) details.push({});

  const multiple = details.length > 1;
  return details.map((detail, index) => {
    const parsed = Date.parse(
      String(
        detail.timestamp ??
          detail.occurredAt ??
          body.exitTimestamp ??
          body.exitAt ??
          body.lastTriggerAt ??
          "",
      ),
    );
    const occurredAt = Number.isFinite(parsed) ? parsed : Date.now();
    const timestamp = new Date(occurredAt).toISOString();

    const providedId = String(detail.eventId ?? body.exitEventId ?? "");
    // Without an explicit timestamp a latched flag would otherwise create a new
    // row on every heartbeat. Buckets of 15 s keep repeated reports of one press
    // a single log entry while still recording separate presses.
    const bucket = Number.isFinite(parsed) ? occurredAt : Math.floor(occurredAt / 15_000) * 15_000;
    const suffix = multiple && !Number.isFinite(parsed) ? `_${index}` : "";
    const fallbackId = `evt_exit_${deviceId.replace(/[^a-zA-Z0-9]/g, "")}_${bucket}${suffix}`;
    const eventId = /^[a-zA-Z0-9_-]{8,120}$/.test(providedId) ? providedId : fallbackId.slice(0, 120);

    return {
      eventId,
      credentialType: "exit" as const,
      credentialReference: "gpio-3",
      result: "granted" as const,
      timestamp,
    };
  });
}

type InventoryProximityPeer = { id: string; irk: string };

function readInventory(value: unknown): {
  cards: string[];
  fingerprints: number[];
  proximity: InventoryProximityPeer[];
} {
  const source = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

  const cards = String(source.cards ?? "")
    .split(",")
    .map((item) => normalizeCredentialUid(item))
    .filter((item) => item.length > 0)
    .slice(0, 10);

  const fingerprints = String(source.fingerprints ?? "")
    .split(",")
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isInteger(item) && item >= 1 && item <= 127)
    .slice(0, 127);

  const proximityById = new Map<string, string>();
  const addPeer = (rawId: unknown, rawIrk: unknown) => {
    const id = normalizeBleId(rawId);
    if (id.length < 4) return;
    const irk = String(rawIrk ?? "").trim().toUpperCase().replace(/[^0-9A-F]/g, "");
    const cleanIrk = /^[0-9A-F]{32}$/.test(irk) ? irk : "";
    if (!proximityById.has(id) || cleanIrk) proximityById.set(id, cleanIrk);
  };
  const rawProximity = source.proximity;
  if (typeof rawProximity === "string") {
    for (const entry of rawProximity.split(",").slice(0, 128)) {
      const equals = entry.indexOf("=");
      if (equals < 0) {
        addPeer(entry, "");
      } else {
        addPeer(entry.slice(0, equals), entry.slice(equals + 1));
      }
    }
  } else if (Array.isArray(rawProximity)) {
    for (const entry of rawProximity.slice(0, 128)) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      addPeer(item.id ?? item.bleAddress ?? item.bleId, item.irk);
    }
  }

  return {
    cards: [...new Set(cards)],
    fingerprints: [...new Set(fingerprints)],
    proximity: [...proximityById.entries()].map(([id, irk]) => ({ id, irk })),
  };
}

// Credentials an administrator deleted for good. The dashboard stores them on
// the entrance record, so a stale inventory report (or a delete command the
// firmware has not applied yet) cannot re-import them into the dashboard after
// a refresh, and a heartbeat rewriting the controller record cannot erase them.
function readTombstones(record: Record<string, unknown>): {
  cards: Set<string>;
  fingerprints: Set<number>;
  proximity: Set<string>;
} {
  const cards = new Set<string>();
  const fingerprints = new Set<number>();
  const proximity = new Set<string>();

  if (Array.isArray(record.deletedCardUids)) {
    for (const value of record.deletedCardUids) {
      const uid = normalizeCredentialUid(value);
      if (uid) cards.add(uid);
    }
  }

  if (Array.isArray(record.deletedFingerprintSlots)) {
    for (const value of record.deletedFingerprintSlots) {
      const slot = Number(value);
      if (Number.isInteger(slot) && slot >= 1 && slot <= 127) fingerprints.add(slot);
    }
  }

  if (Array.isArray(record.deletedProximityIds)) {
    for (const value of record.deletedProximityIds) {
      const id = normalizeBleId(value);
      if (id.length >= 4) proximity.add(id);
    }
  }

  return { cards, fingerprints, proximity };
}

// The cleanup queue only needs a query builder. Keeping the parameter
// structural avoids the generic client type (variants of supabase-js differ in
// their schema generics) leaking into this helper.
type AdminClient = { from: (table: string) => any };

/**
 * Removes a deletion marker for a credential that was enrolled again. The
 * enrollment acknowledgement names the exact UID/slot the sensor just stored,
 * so this runs server-side and cannot lose a race with the dashboard. Without
 * it an old marker kept a fresh credential on the deny-list ("recognised but
 * denied") and made the automatic cleanup delete the template seconds after it
 * was written, which then showed up as an unknown finger at the sensor.
 */
function formatProximityDisplayAddress(value: unknown): string {
  const raw = String(value ?? "").trim().toUpperCase().slice(0, 64);
  const compact = normalizeBleId(raw);
  if (/^[0-9A-F]{12}$/.test(compact) && !raw.includes(":")) {
    return compact.match(/.{2}/g)!.join(":");
  }
  return raw;
}

async function liftProximityTombstone(
  admin: AdminClient,
  entranceId: string,
  bleId: string,
  nowIso: string,
): Promise<void> {
  const normalized = normalizeBleId(bleId);
  if (!entranceId || normalized.length < 4) return;
  const { data, error } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "entrances")
    .eq("record_id", entranceId)
    .maybeSingle();
  if (error || !data) return;
  const payload = (data.payload ?? {}) as Record<string, unknown>;
  if (!Array.isArray(payload.deletedProximityIds)) return;
  const before = payload.deletedProximityIds
    .map((value: unknown) => normalizeBleId(value))
    .filter(Boolean);
  const after = before.filter((value: string) => value !== normalized);
  if (after.length === before.length) return;
  const { error: updateError } = await admin
    .from("app_records")
    .update({
      payload: { ...payload, deletedProximityIds: after },
      updated_at: nowIso,
    })
    .eq("collection_name", "entrances")
    .eq("record_id", entranceId);
  if (updateError) console.error("Proximity tombstone lift failed:", updateError);
}

/**
 * Persists an enrolled phone from its heartbeat acknowledgement. The pairing
 * link page also finalizes the link, but it may be closed before it polls the
 * result; saving here guarantees the phone appears under Manage Proximity and
 * its IRK reaches the next policy beat.
 */
async function saveProximityCredentialFromAck(
  admin: AdminClient,
  options: {
    commandRow: { owner_uid?: unknown; entrance_id?: unknown } | null;
    command: Record<string, unknown>;
    bleAddress: string;
    irk: string;
    nowIso: string;
    deviceOwnerUid?: string | null;
    repairOnly?: boolean;
  },
): Promise<void> {
  const { commandRow, command, bleAddress, irk, nowIso, deviceOwnerUid, repairOnly } = options;
  const normalizedId = normalizeBleId(bleAddress);
  if (normalizedId.length < 4) return;
  const proximityId = `prox_${normalizedId}`;
  const { data: existingRow, error: existingError } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "proximityCredentials")
    .eq("record_id", proximityId)
    .maybeSingle();
  if (existingError) console.error("Proximity credential lookup failed:", existingError);
  const existing = (existingRow?.payload ?? null) as Record<string, unknown> | null;
  const existingIrkRaw = typeof existing?.irk === "string"
    ? existing.irk.trim().toUpperCase().replace(/[^0-9A-F]/g, "")
    : "";
  const finalIrk = /^[0-9A-F]{32}$/.test(irk)
    ? irk
    : (/^[0-9A-F]{32}$/.test(existingIrkRaw) ? existingIrkRaw : "");
  if (repairOnly) {
    // A retried acknowledgement must never recreate a deleted phone. The one
    // exception is a genuine re-enrollment: its command was acknowledged after
    // the deletion marker was written. The heartbeat inventory repair owns
    // missing-row repair and applies the same tombstone and assignee checks.
    const repairEntranceId = String(command.entranceId ?? commandRow?.entrance_id ?? "");
    const tombstone = await readProximityTombstone(admin, repairEntranceId, normalizedId);
    const ackMs = Date.parse(String(command.acknowledgedAt ?? ""));
    const superseded = tombstone.tombstoned &&
      Number.isFinite(ackMs) && tombstone.updatedAtMs > 0 && ackMs > tombstone.updatedAtMs;
    if (tombstone.tombstoned && !superseded) return;
    if (!tombstone.tombstoned) {
      if (!existing) return;
      if (/^[0-9A-F]{32}$/.test(existingIrkRaw) || !finalIrk) return;
      const repairedPayload = { ...existing, irk: finalIrk };
      const { error: repairError } = await admin
        .from("app_records")
        .update({ payload: repairedPayload, updated_at: nowIso })
        .eq("collection_name", "proximityCredentials")
        .eq("record_id", proximityId);
      if (repairError) {
        console.error("Proximity IRK repair failed:", repairError);
      } else {
        console.log("Repaired missing proximity IRK on existing credential:", {
          proximityId,
          bleAddress: formatProximityDisplayAddress(bleAddress),
        });
      }
      return;
    }
    // The marker is older than this completed enrollment: save the row below.
  }
  const savedAssigneeId = String(command.assignedUserId ?? existing?.assignedUserId ?? "").trim();
  if (savedAssigneeId && !(await assigneeRecordExists(admin, savedAssigneeId))) {
    console.log("Skipped proximity credential save for a deleted assignee:", {
      proximityId,
      assignedUserId: savedAssigneeId,
    });
    return;
  }
  const entranceId = String(
    command.entranceId ?? commandRow?.entrance_id ?? existing?.entranceId ?? "",
  );
  const record: Record<string, unknown> = {
    proximityId,
    bleAddress: formatProximityDisplayAddress(bleAddress),
    ...(finalIrk ? { irk: finalIrk } : {}),
    label: String(command.label ?? command.assignedName ?? existing?.label ?? "Bluetooth Phone").slice(0, 80),
    assignedUserId: typeof command.assignedUserId === "string" && command.assignedUserId
      ? command.assignedUserId
      : (existing?.assignedUserId ?? null),
    assignedName: String(command.assignedName ?? existing?.assignedName ?? "Unassigned").slice(0, 120),
    role: String(command.role ?? existing?.role ?? "tenant"),
    entranceId,
    registeredAt: typeof existing?.registeredAt === "string" && existing.registeredAt
      ? existing.registeredAt
      : nowIso,
    enabled: true,
    suspendedForAccess: false,
    source: "device",
  };
  const ownerUid = (typeof deviceOwnerUid === "string" && deviceOwnerUid)
    ? deviceOwnerUid
    : (typeof commandRow?.owner_uid === "string"
      ? commandRow.owner_uid
      : (typeof command.ownerUid === "string" ? command.ownerUid : null));
  const { error: saveError } = await admin
    .from("app_records")
    .upsert(
      {
        collection_name: "proximityCredentials",
        record_id: proximityId,
        owner_uid: ownerUid,
        entrance_id: entranceId || null,
        payload: record,
        updated_at: nowIso,
      },
      { onConflict: "collection_name,record_id" },
    );
  if (saveError) {
    console.error("Proximity credential save from heartbeat failed:", saveError);
    return;
  }
  console.log("Proximity credential saved from heartbeat ack:", {
    proximityId,
    bleAddress: formatProximityDisplayAddress(bleAddress),
    irkSaved: Boolean(finalIrk),
  });
  await liftProximityTombstone(admin, entranceId, normalizedId, nowIso);
  await cancelStaleProximityDeleteCommands(admin, {
    deviceId: String(command.deviceId ?? ""),
    bleId: normalizedId,
    nowIso,
  });

  const linkId = typeof command.linkId === "string" ? command.linkId : "";
  if (!linkId) return;
  const { data: linkRow, error: linkError } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "proximityEnrollLinks")
    .eq("record_id", linkId)
    .maybeSingle();
  if (linkError || !linkRow?.payload) return;
  const link = linkRow.payload as Record<string, unknown>;
  if (link.status === "consumed") return;
  await admin
    .from("app_records")
    .update({
      payload: {
        ...link,
        status: "consumed",
        consumedAt: nowIso,
        bleAddress: record.bleAddress,
        proximityId,
        commandId: String(command.commandId ?? link.commandId ?? ""),
        irk: finalIrk || null,
      },
      updated_at: nowIso,
    })
    .eq("collection_name", "proximityEnrollLinks")
    .eq("record_id", linkId);
}

async function liftEntranceTombstones(
  admin: AdminClient,
  options: { entranceId: string; uid?: string; slot?: number; nowIso: string },
): Promise<void> {
  const { entranceId, nowIso } = options;
  const uid = normalizeCredentialUid(options.uid);
  const slot = Number(options.slot);
  const validSlot = Number.isInteger(slot) && slot >= 1 && slot <= 127;
  if (!entranceId || (!uid && !validSlot)) return;

  const { data, error } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "entrances")
    .eq("record_id", entranceId)
    .maybeSingle();

  if (error) {
    console.error("Credential tombstone lift lookup failed:", error);
    return;
  }
  if (!data) return;

  const payload = (data.payload ?? {}) as Record<string, unknown>;
  const cards = Array.isArray(payload.deletedCardUids)
    ? [...new Set(payload.deletedCardUids.map((value) => normalizeCredentialUid(value)).filter(Boolean))]
    : [];
  const slots = Array.isArray(payload.deletedFingerprintSlots)
    ? payload.deletedFingerprintSlots
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value >= 1 && value <= 127)
    : [];

  const nextCards = uid ? cards.filter((value) => value !== uid) : cards;
  const nextSlots = validSlot ? slots.filter((value) => value !== slot) : slots;
  if (nextCards.length === cards.length && nextSlots.length === slots.length) return;

  const { error: updateError } = await admin
    .from("app_records")
    .update({
      payload: {
        ...payload,
        deletedCardUids: nextCards,
        deletedFingerprintSlots: nextSlots,
      },
      updated_at: nowIso,
    })
    .eq("collection_name", "entrances")
    .eq("record_id", entranceId);

  if (updateError) {
    console.error("Credential tombstone lift failed:", updateError);
  } else {
    console.log("Lifted credential tombstone for a fresh enrollment:", {
      entranceId,
      uid: uid || null,
      slot: validSlot ? slot : null,
    });
  }
}

/**
 * Queues a delete command for every permanently deleted credential the
 * controller still reports in its inventory. The dashboard sends the same
 * command while it is open, but that request is lost when the tab closes, the
 * controller is offline, or the acknowledgement times out. Re-queued here, the
 * cleanup completes on the controller's own schedule and the tombstone keeps
 * blocking the credential until it is really gone. Best effort by design: a
 * failure is logged and the next beat tries again.
 */
async function queueTombstonedHardwareCleanup(
  admin: AdminClient,
  options: {
    deviceId: string;
    ownerUid: string;
    entranceId: string;
    nowIso: string;
    tombstones: { cards: Set<string>; fingerprints: Set<number>; proximity: Set<string> };
    inventory: {
      cards: string[];
      fingerprints: number[];
      proximity: Array<{ id: string; irk: string }>;
    };
    capabilities: Record<string, unknown>;
  },
): Promise<void> {
  const { deviceId, ownerUid, entranceId, nowIso, tombstones, inventory, capabilities } = options;

  // Firmware without remote deletion would only accumulate failed commands.
  const canDeleteCards = capabilities.rfidEnrollment === true;
  const canDeleteFingerprints = capabilities.fingerprintEnrollment === true;
  const canDeleteProximity = capabilities.proximityEnrollment !== false;

  const cardUids = canDeleteCards
    ? inventory.cards.filter((uid) => tombstones.cards.has(uid)).slice(0, 8)
    : [];
  const fingerprintSlots = canDeleteFingerprints
    ? inventory.fingerprints.filter((slot) => tombstones.fingerprints.has(slot)).slice(0, 8)
    : [];
  const proximityIds = canDeleteProximity
    ? inventory.proximity.map((peer) => peer.id).filter((id) => tombstones.proximity.has(id)).slice(0, 8)
    : [];
  if (cardUids.length === 0 && fingerprintSlots.length === 0 && proximityIds.length === 0) return;

  // A command that was created moments ago is (or will be) delivered by an
  // earlier beat. Re-queueing on every 250 ms beat would flood the controller
  // and the enrollment table, so a credential is retried at most once every 90
  // seconds until the sensor stops reporting it. The window is short on purpose:
  // a five-minute window also suppressed a genuinely new deletion after the
  // same card/slot had been re-enrolled and removed again inside it, which left
  // the hardware copy behind.
  const cutoff = new Date(Date.parse(nowIso) - 90_000).toISOString();
  const { data: recent, error: readError } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "enrollmentCommands")
    .filter("payload->>deviceId", "eq", deviceId)
    .gte("updated_at", cutoff)
    .limit(100);

  if (readError) {
    console.error("Automatic credential cleanup check failed:", readError);
    return;
  }

  const queued = new Set<string>();
  for (const row of recent ?? []) {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    const commandType = String(payload.commandType ?? "");
    if (commandType === "delete-rfid") {
      const uid = normalizeCredentialUid(payload.uid);
      if (uid) queued.add(`card:${uid}`);
    } else if (commandType === "delete-fingerprint") {
      const slot = Number(payload.sensorTemplateId);
      if (Number.isInteger(slot)) queued.add(`fp:${slot}`);
    } else if (commandType === "delete-proximity") {
      const id = normalizeBleId(payload.bleAddress ?? payload.bleId);
      if (id.length >= 4) queued.add(`prox:${id}`);
    }
  }

  const expiresAt = new Date(Date.parse(nowIso) + 120_000).toISOString();
  const command = (
    kind: "rfid" | "fingerprint" | "proximity",
    target: { uid?: string; sensorTemplateId?: number; bleAddress?: string },
  ): Record<string, unknown> => {
    const commandId = `cmd_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
    const commandType = kind === "rfid"
      ? "delete-rfid"
      : kind === "fingerprint"
        ? "delete-fingerprint"
        : "delete-proximity";
    return {
      commandId,
      deviceId,
      entranceId,
      requestedBy: "system",
      requestedByName: "Automatic credential cleanup",
      commandType,
      kind,
      label: null,
      action: "delete",
      requestedAt: nowIso,
      expiresAt,
      status: "pending",
      deliveredAt: null,
      deliveryNonce: null,
      acknowledgedAt: null,
      result: null,
      errorCode: null,
      uid: kind === "rfid" ? target.uid ?? null : null,
      sensorTemplateId: kind === "fingerprint" ? target.sensorTemplateId ?? null : null,
      bleAddress: kind === "proximity" ? target.bleAddress ?? null : null,
      isDemo: false,
    };
  };

  const rows: Array<Record<string, unknown>> = [];
  for (const uid of cardUids) {
    if (queued.has(`card:${uid}`)) continue;
    const payload = command("rfid", { uid });
    rows.push({
      collection_name: "enrollmentCommands",
      record_id: payload.commandId,
      owner_uid: ownerUid,
      entrance_id: entranceId,
      payload,
      updated_at: nowIso,
    });
  }
  for (const slot of fingerprintSlots) {
    if (queued.has(`fp:${slot}`)) continue;
    const payload = command("fingerprint", { sensorTemplateId: slot });
    rows.push({
      collection_name: "enrollmentCommands",
      record_id: payload.commandId,
      owner_uid: ownerUid,
      entrance_id: entranceId,
      payload,
      updated_at: nowIso,
    });
  }
  for (const id of proximityIds) {
    if (queued.has(`prox:${id}`)) continue;
    const payload = command("proximity", { bleAddress: id });
    rows.push({
      collection_name: "enrollmentCommands",
      record_id: payload.commandId,
      owner_uid: ownerUid,
      entrance_id: entranceId,
      payload,
      updated_at: nowIso,
    });
  }

  if (rows.length === 0) return;

  const { error } = await admin.from("app_records").insert(rows);
  if (error) {
    console.error("Automatic credential cleanup queue failed:", error);
    return;
  }
  console.log("Queued automatic credential cleanup:", {
    deviceId,
    cards: cardUids.length,
    fingerprints: fingerprintSlots.length,
    proximity: proximityIds.length,
    queued: rows.length,
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ error: "POST required" }, 405);

  try {
    const deviceToken = req.headers.get("x-device-token") ?? "";
    if (deviceToken.length < 32 || deviceToken.length > 256) {
      return reply({ error: "Device authentication required" }, 401);
    }

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return reply({ error: "Invalid JSON body" }, 400);
    }

    const deviceId = body.deviceId;
    if (!validId(deviceId)) return reply({ error: "Invalid device ID" }, 400);

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const secretKey = getSecretKey();
    if (!supabaseUrl || !secretKey) {
      console.error("Supabase URL or server secret is missing.");
      return reply({ error: "Server configuration error" }, 500);
    }

    const admin = createClient(supabaseUrl, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const presentedHash = await sha256(deviceToken);
    // The credential check and the controller read are independent, so both are
    // started together: the controller row is needed on every beat and this
    // removes one serial round trip from every poll. The controller row is only
    // used after the token below verifies, so starting its read early exposes
    // nothing; a request with a bad token discards it.
    const credentialLookup = Promise.resolve(
      admin
        .from("device_credentials")
        .select("token_hash")
        .eq("device_id", deviceId)
        .maybeSingle(),
    );
    const deviceLookup = Promise.resolve(
      admin
        .from("app_records")
        .select("payload,owner_uid,entrance_id")
        .eq("collection_name", "devices")
        .eq("record_id", deviceId)
        .maybeSingle(),
    );

    const [credentialResult, deviceResult] = await Promise.all([
      credentialLookup,
      deviceLookup,
    ]);
    const credential = credentialResult.data;
    const credentialError = credentialResult.error;

    if (credentialError) {
      console.error("Device credential lookup failed:", credentialError);
      return reply({ error: "Device authentication service unavailable" }, 500);
    }
    if (!credential || !safeEqual(String(credential.token_hash), presentedHash)) {
      return reply({ error: "Device authentication failed" }, 401);
    }

    const deviceRecord = deviceResult.data;
    const deviceReadError = deviceResult.error;

    if (deviceReadError) {
      console.error("Controller lookup failed:", deviceReadError);
      return reply({ error: "Controller lookup failed" }, 500);
    }
    if (!deviceRecord) return reply({ error: "Controller record not found" }, 404);

    const now = new Date();
    const nowIso = now.toISOString();
    const oldDevice = (deviceRecord.payload ?? {}) as Record<string, unknown>;

    const firmwareVersion = typeof body.firmwareVersion === "string"
      ? body.firmwareVersion.slice(0, 40)
      : String(oldDevice.firmwareVersion ?? "unknown");

    const ipAddress = typeof body.ipAddress === "string"
      ? body.ipAddress.slice(0, 64)
      : String(oldDevice.ipAddress ?? "");

    const lockState = ["locked", "unlocked", "unknown"].includes(String(body.lockState))
      ? String(body.lockState)
      : "unknown";

    // Start looking for a pending remote-unlock command immediately, before the
    // device write, credential policy and access-log work below. Those run while
    // this query is in flight, so the command claim at the end of the beat is not
    // queued behind them. Delivery latency is the floor on how fast the relay can
    // actuate, so this is the part of the path worth shortening.
    //
    // Never look for a command on a beat that acknowledges one, and never while
    // the relay is already released: the firmware is busy with the current cycle.
    //
    // Promise.resolve is required, not decoration: a PostgREST builder only
    // sends its request when it is awaited or adopted by a promise, so the bare
    // builder assigned here issued nothing and this query really ran at the
    // final await, after the device write. Wrapping it starts the HTTP call now,
    // so it overlaps the rest of the beat.
    const pendingUnlockPromise =
      body.acknowledgement || body.ackOnly === true || lockState === "unlocked" ||
        ((oldDevice.capabilities ?? {}) as Record<string, unknown>).remoteUnlock !== true
        ? null
        : Promise.resolve(
          admin
            .from("app_records")
            .select("record_id,payload")
            .eq("collection_name", "unlockCommands")
            .filter("payload->>deviceId", "eq", deviceId)
            .filter("payload->>status", "eq", "pending")
            .order("updated_at", { ascending: true })
            .limit(5),
        );

    const updatedDevice: Record<string, unknown> = {
      ...oldDevice,
      deviceId,
      status: "online",
      firmwareVersion,
      lastSeen: nowIso,
      ipAddress,
      lastReportedLockState: lockState,
      lockStateReportedAt: nowIso,
      inventory: readInventory(body.inventory),
    };

    // Telemetry only: start the write now and check it before the reply. Awaiting
    // it here put one round trip in front of the pending-command claim, and that
    // claim is the part of the beat the relay actually waits for.
    const deviceUpdate = Promise.resolve(
      admin
        .from("app_records")
        .update({ payload: updatedDevice, updated_at: nowIso })
        .eq("collection_name", "devices")
        .eq("record_id", deviceId),
    ).then(({ error }) => error).catch((error) => error);

    // Telemetry only: do not make the controller wait for this write before it
    // receives its command. A failure here must never fail the heartbeat.
    void admin
      .from("device_credentials")
      .update({ last_used_at: nowIso })
      .eq("device_id", deviceId)
      .then(({ error }) => {
        if (error) console.error("Device credential touch failed:", error);
      });

    // A website user can close the enrollment dialog before presenting the
    // credential. The dashboard marks that exact command cancelled, so the
    // keepalive beat sent by a running enrollment answers with a cancel flag and
    // the controller leaves enrollment mode at once. Without the flag it waited
    // for its own 90 second fallback timeout. A command row that is missing, or
    // that no longer matches this device and delivery nonce, is treated the same
    // way: the controller must not keep waiting for a command the server does
    // not know.
    let enrollmentCancelled = false;
    const runningEnrollment = body.enrolling;
    if (
      runningEnrollment &&
      typeof runningEnrollment === "object" &&
      !Array.isArray(runningEnrollment)
    ) {
      const running = runningEnrollment as Record<string, unknown>;
      const runningCommandId = running.commandId;
      const runningNonce = running.deliveryNonce;
      if (
        validId(runningCommandId) &&
        typeof runningNonce === "string" &&
        runningNonce.length >= 20
      ) {
        const { data: runningRecord, error: runningError } = await admin
          .from("app_records")
          .select("payload")
          .eq("collection_name", "enrollmentCommands")
          .eq("record_id", runningCommandId)
          .maybeSingle();

        if (runningError) {
          console.error("Running enrollment lookup failed:", runningError);
        } else {
          const runningPayload = (runningRecord?.payload ?? null) as
            | Record<string, unknown>
            | null;
          enrollmentCancelled = !runningPayload ||
            runningPayload.deviceId !== deviceId ||
            runningPayload.deliveryNonce !== runningNonce ||
            runningPayload.status === "cancelled";
        }
      }
    }

    let commandForDevice: Record<string, unknown> | null = null;

    // Never fetch another command in the same heartbeat used to acknowledge one.
    if (!body.acknowledgement && body.ackOnly !== true && lockState !== "unlocked") {
      const capabilities = (updatedDevice.capabilities ?? {}) as Record<string, unknown>;

      // Check remote unlock commands first, preserving existing behaviour.
      if (capabilities.remoteUnlock === true) {
        const candidateResult = pendingUnlockPromise ? await pendingUnlockPromise : null;
        const candidates = candidateResult?.data;
        const candidatesError = candidateResult?.error;

        if (candidatesError) {
          // Degrade to "no command this beat": the firmware polls again in
          // 250 ms, whereas a 500 makes it treat the whole beat as broken.
          console.error("Pending unlock command query failed:", candidatesError);
        }

        // Pick the newest still-valid undelivered command in one pass. The
        // controller's current setting wins over the value stamped when the
        // command was queued, so editing the unlock duration also governs
        // requests that are already pending. Normalise instead of dropping the
        // command: a stale or malformed value must never block an unlock.
        const staleRows: Array<{ recordId: string; payload: Record<string, unknown> }> = [];
        let best: {
          recordId: string;
          pending: Record<string, unknown>;
          expiry: number;
          requested: number;
        } | null = null;

        for (const row of candidates ?? []) {
          const pending = (row.payload ?? {}) as Record<string, unknown>;
          if (pending.deviceId !== deviceId || pending.status !== "pending") continue;

          const expiry = Date.parse(String(pending.expiresAt ?? ""));
          if (!Number.isFinite(expiry) || expiry <= now.getTime()) {
            staleRows.push({ recordId: row.record_id, payload: pending });
            continue;
          }
          if (typeof pending.deliveredAt === "string") continue;

          const requested = Date.parse(String(pending.requestedAt ?? ""));
          const score = Number.isFinite(requested) ? requested : 0;
          if (!best || score > best.requested) {
            best = { recordId: row.record_id, pending, expiry, requested: score };
          }
        }

        // Expiring stale rows is housekeeping. Doing it inline put one serial
        // write per stale command in front of the new unlock, so a burst of
        // timed-out taps made the next tap slower. Run it after the claim.
        const expireStale = () => {
          if (staleRows.length === 0) return;
          const job = Promise.all(staleRows.map((row) =>
            admin
              .from("app_records")
              .update({
                payload: {
                  ...row.payload,
                  status: "expired",
                  result: "timeout",
                  errorCode: "command-expired",
                },
                updated_at: nowIso,
              })
              .eq("collection_name", "unlockCommands")
              .eq("record_id", row.recordId)
              .filter("payload->>status", "eq", "pending")
          )).catch((cleanupError) => {
            console.error("Expired command cleanup failed:", cleanupError);
          });
          // Keep the response off this write, but let the runtime finish it after
          // the reply instead of dropping it with the isolate.
          runAfterReply(job);
        };

        // The requester's account and access window are re-checked at delivery.
        // A command queued moments before the end date must not open the door
        // after it has passed.
        if (
          best &&
          !(await unlockRequesterAllowed(admin, String(best.pending.requestedBy ?? '')))
        ) {
          const rejected = best.pending;
          const { error: rejectError } = await admin
            .from('app_records')
            .update({
              payload: {
                ...rejected,
                status: 'failed',
                result: 'rejected',
                errorCode: 'access-expired',
                completedAt: nowIso,
              },
              updated_at: nowIso,
            })
            .eq('collection_name', 'unlockCommands')
            .eq('record_id', best.recordId)
            .filter('payload->>status', 'eq', 'pending');
          if (rejectError) console.error('Rejected unlock command update failed:', rejectError);
          best = null;
        }

        if (best) {
          const pending = best.pending;
          const configuredDuration = Number(
            updatedDevice.unlockDurationMs ?? pending.unlockDurationMs ?? 3000,
          );
          const duration = Number.isFinite(configuredDuration)
            ? Math.min(Math.max(Math.round(configuredDuration), 500), 20_000)
            : 3000;
          const nonce = crypto.randomUUID();

          const { data: claimed, error: claimError } = await admin
            .from("app_records")
            .update({
              payload: { ...pending, deliveredAt: nowIso, deliveryNonce: nonce },
              updated_at: nowIso,
            })
            .eq("collection_name", "unlockCommands")
            .eq("record_id", best.recordId)
            .filter("payload->>status", "eq", "pending")
            .is("payload->>deliveredAt", null)
            .select("record_id")
            .maybeSingle();

          if (claimError) {
            // The command stays pending, so the next beat can claim it.
            console.error("Unlock command claim failed:", claimError);
          }

          if (claimed) {
            commandForDevice = {
              commandId: pending.commandId,
              deviceId,
              commandType: "remote-unlock",
              deliveryNonce: nonce,
              expiresAt: pending.expiresAt,
              expiresAtMs: best.expiry,
              unlockDurationMs: duration,
            };
          }

          expireStale();
        } else {
          expireStale();
        }
      }

      // If there is no unlock command, check for credential commands
      // (enrollment, single deletion, or a full credential wipe).
      if (!commandForDevice) {
        const { data: candidates, error: candidatesError } = await admin
          .from("app_records")
          .select("record_id,payload")
          .eq("collection_name", "enrollmentCommands")
          .filter("payload->>deviceId", "eq", deviceId)
          .filter("payload->>status", "eq", "pending")
          .order("updated_at", { ascending: true })
          .limit(20);

        if (candidatesError) {
          console.error("Pending enrollment query failed:", candidatesError);
        }

        for (const row of candidates ?? []) {
          const pending = (row.payload ?? {}) as Record<string, unknown>;
          if (pending.deviceId !== deviceId || pending.status !== "pending") continue;

          const expiry = Date.parse(String(pending.expiresAt ?? ""));

          if (!Number.isFinite(expiry) || expiry <= now.getTime()) {
            await admin
              .from("app_records")
              .update({
                payload: {
                  ...pending,
                  status: "expired",
                  result: "timeout",
                  errorCode: "command-expired",
                },
                updated_at: nowIso,
              })
              .eq("collection_name", "enrollmentCommands")
              .eq("record_id", row.record_id)
              .filter("payload->>status", "eq", "pending");
            continue;
          }

          if (typeof pending.deliveredAt === "string") continue;

          const commandType = String(pending.commandType ?? "");
          const isRfidCommand = commandType === "enroll-rfid" ||
            commandType === "delete-rfid" ||
            commandType === "clear-rfid";
          const isFingerprintCommand = commandType === "enroll-fingerprint" ||
            commandType === "delete-fingerprint" ||
            commandType === "clear-fingerprint";
          const isProximityCommand = commandType === "enroll-proximity" ||
            commandType === "delete-proximity" ||
            commandType === "clear-proximity";
          if (!isRfidCommand && !isFingerprintCommand && !isProximityCommand) continue;

          const kind = isRfidCommand ? "rfid" : isFingerprintCommand ? "fingerprint" : "proximity";
          if (pending.kind && pending.kind !== kind) continue;

          if (
            (kind === "rfid" && capabilities.rfidEnrollment !== true) ||
            (kind === "fingerprint" && capabilities.fingerprintEnrollment !== true) ||
            (kind === "proximity" && capabilities.proximityEnrollment === false)
          ) continue;

          const nonce = crypto.randomUUID();
          const claimedPayload = {
            ...pending,
            deliveredAt: nowIso,
            deliveryNonce: nonce,
            ...(commandType === "enroll-proximity"
              ? {
                pairingWindowExpiresAt: new Date(now.getTime() + PROXIMITY_PAIR_WINDOW_MS).toISOString(),
              }
              : {}),
          };

          const { data: claimed, error: claimError } = await admin
            .from("app_records")
            .update({ payload: claimedPayload, updated_at: nowIso })
            .eq("collection_name", "enrollmentCommands")
            .eq("record_id", row.record_id)
            .filter("payload->>status", "eq", "pending")
            .is("payload->>deliveredAt", null)
            .select("record_id")
            .maybeSingle();

          if (claimError) {
            // Another beat may have claimed it; leave the row pending.
            console.error("Enrollment command claim failed:", claimError);
          }
          if (!claimed) continue;

          const requestedTemplateId = Number(pending.sensorTemplateId);

          commandForDevice = {
            commandId: pending.commandId,
            deviceId,
            commandType,
            kind,
            label: pending.label,
            uid: typeof pending.uid === "string" ? pending.uid : null,
            bleAddress: typeof pending.bleAddress === "string" ? pending.bleAddress : null,
            sensorTemplateId: Number.isInteger(requestedTemplateId) && requestedTemplateId > 0
              ? requestedTemplateId
              : null,
            pairingCode: typeof pending.pairingCode === "string" ? pending.pairingCode : null,
            deliveryNonce: nonce,
            expiresAt: pending.expiresAt,
            expiresAtMs: expiry,
          };
          break;
        }
      }
    }

    const ownerUid = typeof deviceRecord.owner_uid === "string"
      ? deviceRecord.owner_uid
      : null;
    const entranceId = typeof updatedDevice.entranceId === "string"
      ? updatedDevice.entranceId
      : (typeof deviceRecord.entrance_id === "string" ? deviceRecord.entrance_id : null);

    // A successful enrollment acknowledgement names the credential the sensor
    // just stored. Its earlier deletion marker must be lifted before the
    // credential-policy block reads it: otherwise this same beat would deny the
    // fresh credential and queue a delete command for the template that was
    // just written (which is what made a new finger read as "unknown").
    const justEnrolledCards = new Set<string>();
    const justEnrolledFingerprints = new Set<number>();
    const ackBody = body.acknowledgement;
    if (ackBody && typeof ackBody === "object" && !Array.isArray(ackBody)) {
      const ack = ackBody as Record<string, unknown>;
      if (ack.result === "success") {
        const ackType = String(ack.commandType ?? "");
        if (ackType === "enroll-rfid") {
          const uid = normalizeCredentialUid(ack.uid);
          if (uid) justEnrolledCards.add(uid);
        } else if (ackType === "enroll-fingerprint") {
          const slot = Number(ack.sensorTemplateId);
          if (Number.isInteger(slot) && slot >= 1 && slot <= 127) {
            justEnrolledFingerprints.add(slot);
          }
        }
      }
    }

    if (entranceId && (justEnrolledCards.size > 0 || justEnrolledFingerprints.size > 0)) {
      for (const uid of justEnrolledCards) {
        await liftEntranceTombstones(admin, { entranceId, uid, nowIso });
      }
      for (const slot of justEnrolledFingerprints) {
        await liftEntranceTombstones(admin, { entranceId, slot, nowIso });
      }
    }

    let disabledCards: string[] = [];
    let disabledFingerprints: number[] = [];
    // Cards the controller may keep in its local allow-list. Firmware adds
    // these, which makes a card created or re-created in the website usable
    // without scanning it into the controller's menu first.
    let allowedCards: string[] = [];
    // True only when this beat computed a complete credential policy. A partial
    // one is left out of the response so the controller keeps the deny-list it
    // already has instead of replacing it with an empty one.
    let credentialPolicyOk = false;
    // Custom credential names let access logs show the label an administrator
    // assigned instead of a generic UID or sensor slot.
    const cardLabels = new Map<string, string>();
    const fingerprintLabels = new Map<number, string>();
    const proximityLabels = new Map<string, string>();
    const activeProximityIds = new Set<string>();
    const disabledProximityIds = new Set<string>();
    // Persisted IRKs keyed by the canonical BLE identity. Sent on every beat so
    // the controller can resolve rotating phone RPAs after a reboot, reflash or
    // NVS reset without pairing the phone again.
    const proximityIrkById = new Map<string, string>();
    // Credentials the backend knows are revoked: switched off, suspended by an
    // access revoke, permanently deleted, or attached to a revoked person. The
    // controller reports every refusal as a plain denial, so this is what lets
    // the access log label a revoked credential as revoked instead of denied.
    const revokedCardUids = new Set<string>();
    const revokedFingerprintSlots = new Set<number>();
    // Tombstoned (permanently deleted) credentials — tracked separately so
    // they are logged as "denied" rather than "revoked" even if they were
    // previously in a revoked list.
    const tombstonedCardUids = new Set<string>();
    const tombstonedFingerprintSlots = new Set<number>();

    if (ownerUid && entranceId) {
      try {
        // Permanent-deletion markers live on the entrance record (the dashboard
        // writes them there, and a heartbeat never rewrites that row). The
        // credential rows do not depend on it, so all three reads start
        // together: the entrance read used to be one serial round trip in front
        // of the policy, and so in front of the command reply.
        const entranceLookup = Promise.resolve(
          admin
            .from("app_records")
            .select("payload,updated_at")
            .eq("collection_name", "entrances")
            .eq("record_id", entranceId)
            .maybeSingle(),
        );

        const [entranceResult, cardResult, fingerprintResult, proximityResult] = await Promise.all([
          entranceLookup,
          admin
            .from("app_records")
            .select("record_id,payload,updated_at")
            .eq("collection_name", "rfidCards")
            .eq("owner_uid", ownerUid),
          admin
            .from("app_records")
            .select("record_id,payload,updated_at")
            .eq("collection_name", "fingerprintRecords")
            .eq("owner_uid", ownerUid),
          // Proximity credentials can be created by an administrator whose
          // account differs from the controller owner. Match either the device
          // owner or the entrance so every enrolled phone reaches the policy.
          admin
            .from("app_records")
            .select("record_id,payload,updated_at")
            .eq("collection_name", "proximityCredentials")
            .or(`owner_uid.eq.${ownerUid},entrance_id.eq.${entranceId}`),
        ]);

        const entranceRecord = entranceResult.data;
        const entranceReadError = entranceResult.error;

        // The deletion markers are an enhancement, never a precondition for the
        // deny-list. Omitting the whole policy when this read failed was the live
        // failure mode: the controller kept an empty deny-list and an empty
        // allow-list, so a revoked finger still opened the door while a card
        // created in the website was refused. Degrade instead: no markers this
        // beat and no inventory import (the only step that could resurrect a
        // deleted credential), but the credential policy is still sent.
        const tombstonesUsable = !entranceReadError;
        if (entranceReadError) {
          console.error("Credential tombstone lookup failed:", entranceReadError);
        }

        const tombstones = tombstonesUsable
          ? readTombstones((entranceRecord?.payload ?? {}) as Record<string, unknown>)
          : {
            cards: new Set<string>(),
            fingerprints: new Set<number>(),
            proximity: new Set<string>(),
          };
        const inventory = readInventory(body.inventory);
        // Never import a credential the administrator deleted permanently, even
        // while the controller's inventory report is still stale. Without the
        // markers no import runs at all, so a stale inventory cannot resurrect
        // anything during a degraded beat.
        const importableCards = tombstonesUsable
          ? inventory.cards.filter((uid) => !tombstones.cards.has(uid))
          : [];
        const importableFingerprints = tombstonesUsable
          ? inventory.fingerprints.filter((slot) => !tombstones.fingerprints.has(slot))
          : [];

        if (cardResult.error || fingerprintResult.error || proximityResult.error) {
          // Never send an empty policy after a read failure: the controller would
          // clear its offline deny-list and re-enable credentials an admin blocked.
          console.error(
            "Credential policy read failed:",
            cardResult.error ?? fingerprintResult.error ?? proximityResult.error,
          );
          throw new Error("Credential policy lookup failed");
        }
        let proximityRows = (proximityResult.data ?? []) as CredentialRow[];
        // Remove placeholder phones left by older inventory imports. A real
        // enrolment always carries the user and label from its pairing link.
        const staleProximityRowIds = proximityRows
          .filter((row) => looksControllerImported((row.payload ?? {}) as Record<string, unknown>, PROXIMITY_AUTO_LABEL))
          .map((row) => row.record_id);
        if (staleProximityRowIds.length > 0) {
          const { error: staleProximityError } = await admin
            .from("app_records")
            .delete()
            .eq("collection_name", "proximityCredentials")
            .in("record_id", staleProximityRowIds);
          if (staleProximityError) console.error("Phantom proximity cleanup failed:", staleProximityError);
          proximityRows = proximityRows.filter((row) => !staleProximityRowIds.includes(row.record_id));
        }

        type CredentialRow = {
          record_id: string;
          payload: Record<string, unknown> | null;
          updated_at: string | null;
        };

        // A credential row saved after the entrance's marker was last written is
        // a deliberate re-add (a re-enrollment whose dashboard marker update was
        // lost, or a manually re-created card). The live row wins over the stale
        // marker, so no valid credential stays on the deny-list and the cleanup
        // queue does not delete it. A user delete writes the marker and then
        // removes the row, so this cannot resurrect a deleted credential.
        const entranceUpdatedAt = Date.parse(
          String((entranceRecord as { updated_at?: string } | null)?.updated_at ?? ""),
        );
        let markersLifted = false;
        const liftStaleMarkers = (
          rows: CredentialRow[],
          keyOf: (payload: Record<string, unknown>) => string,
          hasMarker: (key: string) => boolean,
          dropMarker: (key: string) => void,
          autoLabel: RegExp,
        ) => {
          if (!Number.isFinite(entranceUpdatedAt)) return;
          for (const row of rows) {
            const payload = (row.payload ?? {}) as Record<string, unknown>;
            const key = keyOf(payload);
            if (!key || !hasMarker(key) || payload.enabled === false) continue;
            // An auto-imported placeholder is not a re-add. Lifting for it would
            // erase a user-delete marker on the beat that re-imports the stale
            // hardware copy, leaving a ghost a manual Reconcile has to remove.
            if (looksControllerImported(payload, autoLabel)) continue;
            const rowUpdatedAt = Date.parse(String(row.updated_at ?? ""));
            if (Number.isFinite(rowUpdatedAt) && rowUpdatedAt > entranceUpdatedAt) {
              dropMarker(key);
              markersLifted = true;
            }
          }
        };

        liftStaleMarkers(
          (cardResult.data ?? []) as CredentialRow[],
          (payload) => normalizeCredentialUid(payload.uid),
          (key) => tombstones.cards.has(key),
          (key) => tombstones.cards.delete(key),
          CARD_AUTO_LABEL,
        );
        liftStaleMarkers(
          (fingerprintResult.data ?? []) as CredentialRow[],
          (payload) => {
            const id = Number(payload.sensorTemplateId);
            return Number.isInteger(id) && id >= 1 && id <= 127 ? String(id) : "";
          },
          (key) => tombstones.fingerprints.has(Number(key)),
          (key) => tombstones.fingerprints.delete(Number(key)),
          FINGERPRINT_AUTO_LABEL,
        );
        liftStaleMarkers(
          proximityRows,
          (payload) => normalizeBleId(payload.bleAddress ?? payload.bleId ?? payload.irk),
          (key) => tombstones.proximity.has(key),
          (key) => tombstones.proximity.delete(key),
          PROXIMITY_AUTO_LABEL,
        );

        // A deleted phone's row must leave the dashboard immediately too. The
        // tombstone blocks re-import and the cleanup queue below erases its bond
        // and NVS peer from the controller.
        const tombstonedProximityRowIds = proximityRows
          .filter((row) => {
            const payload = (row.payload ?? {}) as Record<string, unknown>;
            const id = normalizeBleId(payload.bleAddress ?? payload.bleId ?? payload.irk);
            return id.length >= 4 && tombstones.proximity.has(id);
          })
          .map((row) => row.record_id);
        if (tombstonedProximityRowIds.length > 0) {
          const { error: staleTombstoneProximityError } = await admin
            .from("app_records")
            .delete()
            .eq("collection_name", "proximityCredentials")
            .in("record_id", tombstonedProximityRowIds);
          if (staleTombstoneProximityError) {
            console.error("Tombstoned proximity cleanup failed:", staleTombstoneProximityError);
          }
          proximityRows = proximityRows.filter((row) => !tombstonedProximityRowIds.includes(row.record_id));
        }

        if (markersLifted) {
          const { error: liftError } = await admin
            .from("app_records")
            .update({
              payload: {
                ...(entranceRecord?.payload ?? {}),
                deletedCardUids: [...tombstones.cards],
                deletedFingerprintSlots: [...tombstones.fingerprints],
                deletedProximityIds: [...tombstones.proximity],
              },
              updated_at: nowIso,
            })
            .eq("collection_name", "entrances")
            .eq("record_id", entranceId);
          if (liftError) console.error("Credential marker cleanup failed:", liftError);
        }

        // Drop tombstoned rows from the policy/list view and delete them, so a
        // ghost imported before the deletion cannot survive a page refresh.
        const cardRows: CredentialRow[] = [];
        const staleCardRowIds: string[] = [];
        for (const row of (cardResult.data ?? []) as CredentialRow[]) {
          const uid = normalizeCredentialUid(row.payload?.uid);
          if (uid && tombstones.cards.has(uid)) staleCardRowIds.push(row.record_id);
          else cardRows.push(row);
        }

        const fingerprintRows: CredentialRow[] = [];
        const staleFingerprintRowIds: string[] = [];
        for (const row of (fingerprintResult.data ?? []) as CredentialRow[]) {
          const slot = Number(row.payload?.sensorTemplateId);
          if (Number.isInteger(slot) && tombstones.fingerprints.has(slot)) {
            staleFingerprintRowIds.push(row.record_id);
          } else {
            fingerprintRows.push(row);
          }
        }

        if (staleCardRowIds.length > 0) {
          const { error } = await admin
            .from("app_records")
            .delete()
            .eq("collection_name", "rfidCards")
            .in("record_id", staleCardRowIds);
          if (error) console.error("Tombstoned card cleanup failed:", error);
        }
        if (staleFingerprintRowIds.length > 0) {
          const { error } = await admin
            .from("app_records")
            .delete()
            .eq("collection_name", "fingerprintRecords")
            .in("record_id", staleFingerprintRowIds);
          if (error) console.error("Tombstoned fingerprint cleanup failed:", error);
        }

        // A controller-imported row and a website-created row can describe the
        // same credential. Keep the row the administrator labelled and delete the
        // auto-generated duplicate, so the dashboard shows one entry.
        const dedupe = (
          rows: CredentialRow[],
          keyOf: (payload: Record<string, unknown>) => string,
          autoLabel: RegExp,
        ): { keep: CredentialRow[]; remove: string[] } => {
          const groups = new Map<string, CredentialRow[]>();
          const keep: CredentialRow[] = [];
          const remove: string[] = [];

          for (const row of rows) {
            const payload = (row.payload ?? {}) as Record<string, unknown>;
            const key = keyOf(payload);
            if (!key) {
              keep.push(row);
              continue;
            }
            const group = groups.get(key);
            if (group) group.push(row);
            else groups.set(key, [row]);
          }

          for (const group of groups.values()) {
            if (group.length === 1) {
              keep.push(group[0]);
              continue;
            }
            group.sort((a, b) => {
              const aAuto = autoLabel.test(String(a.payload?.label ?? ""));
              const bAuto = autoLabel.test(String(b.payload?.label ?? ""));
              if (aAuto !== bAuto) return aAuto ? 1 : -1;
              const aTime = Date.parse(String(a.updated_at ?? ""));
              const bTime = Date.parse(String(b.updated_at ?? ""));
              return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
            });
            keep.push(group[0]);
            for (const duplicate of group.slice(1)) remove.push(duplicate.record_id);
          }

          return { keep, remove };
        };

        const cardDedupe = dedupe(
          cardRows,
          (payload) => normalizeCredentialUid(payload.uid),
          /^Controller card\b/i,
        );
        const fingerprintDedupe = dedupe(
          fingerprintRows,
          (payload) => {
            const id = Number(payload.sensorTemplateId);
            return Number.isInteger(id) && id >= 1 && id <= 127 ? String(id) : "";
          },
          FINGERPRINT_AUTO_LABEL,
        );

        if (cardDedupe.remove.length > 0) {
          const { error } = await admin
            .from("app_records")
            .delete()
            .eq("collection_name", "rfidCards")
            .in("record_id", cardDedupe.remove);
          if (error) console.error("Duplicate card cleanup failed:", error);
        }
        if (fingerprintDedupe.remove.length > 0) {
          const { error } = await admin
            .from("app_records")
            .delete()
            .eq("collection_name", "fingerprintRecords")
            .in("record_id", fingerprintDedupe.remove);
          if (error) console.error("Duplicate fingerprint cleanup failed:", error);
        }

        const existingCards = new Set(
          cardDedupe.keep
            .map((row) => normalizeCredentialUid(row.payload?.uid))
            .filter((uid) => uid.length > 0),
        );
        const existingFingerprints = new Set(
          fingerprintDedupe.keep
            .map((row) => Number(row.payload?.sensorTemplateId))
            .filter((id) => Number.isInteger(id) && id >= 1 && id <= 127),
        );

        const newCards = importableCards
          .filter((uid) => !existingCards.has(uid))
          .map((uid) => {
            const cardId = `card_${uid}`;
            return {
              collection_name: "rfidCards",
              record_id: cardId,
              owner_uid: ownerUid,
              entrance_id: entranceId,
              payload: {
                cardId,
                uid,
                label: `Controller card ${uid}`,
                assignedUserId: null,
                assignedName: "Unassigned",
                role: "unknown",
                entranceId,
                registeredAt: nowIso,
                enabled: true,
                source: "device",
              },
              updated_at: nowIso,
            };
          });

        const newFingerprints = importableFingerprints
          .filter((id) => !existingFingerprints.has(id))
          .map((sensorTemplateId) => {
            const recordId = `fp_${deviceId.replace(/[^a-zA-Z0-9]/g, "")}_${sensorTemplateId}`;
            return {
              collection_name: "fingerprintRecords",
              record_id: recordId,
              owner_uid: ownerUid,
              entrance_id: entranceId,
              payload: {
                recordId,
                sensorTemplateId,
                label: `Fingerprint ${sensorTemplateId}`,
                assignedUserId: null,
                assignedName: "Unassigned",
                role: "unknown",
                entranceId,
                registeredAt: nowIso,
                enabled: true,
                source: "device",
              },
              updated_at: nowIso,
            };
          });

        if (newCards.length > 0) {
          const { error } = await admin
            .from("app_records")
            .upsert(newCards, { onConflict: "collection_name,record_id", ignoreDuplicates: true });
          if (error) console.error("Card inventory import failed:", error);
        }

        if (newFingerprints.length > 0) {
          const { error } = await admin
            .from("app_records")
            .upsert(newFingerprints, { onConflict: "collection_name,record_id", ignoreDuplicates: true });
          if (error) console.error("Fingerprint inventory import failed:", error);
        }

        // The website may have written its own labelled row for a credential this
        // same heartbeat just imported (enrolment finishes between our read and
        // the import). Merge the inserted rows again so the duplicate is removed
        // now rather than surviving until the next heartbeat.
        const reconcile = async (
          collection: "rfidCards" | "fingerprintRecords",
          kept: CredentialRow[],
          inserted: Array<{
            record_id: string;
            payload: Record<string, unknown>;
            updated_at: string;
          }>,
          keyOf: (payload: Record<string, unknown>) => string,
          autoLabel: RegExp,
        ): Promise<CredentialRow[]> => {
          if (inserted.length === 0) return kept;
          const merged = dedupe([...kept, ...inserted], keyOf, autoLabel);
          if (merged.remove.length > 0) {
            const { error } = await admin
              .from("app_records")
              .delete()
              .eq("collection_name", collection)
              .in("record_id", merged.remove);
            if (error) console.error("Post-import duplicate cleanup failed:", error);
          }
          return merged.keep;
        };

        const finalCardRows = await reconcile(
          "rfidCards",
          cardDedupe.keep,
          newCards,
          (payload) => normalizeCredentialUid(payload.uid),
          CARD_AUTO_LABEL,
        );
        const finalFingerprintRows = await reconcile(
          "fingerprintRecords",
          fingerprintDedupe.keep,
          newFingerprints,
          (payload) => {
            const id = Number(payload.sensorTemplateId);
            return Number.isInteger(id) && id >= 1 && id <= 127 ? String(id) : "";
          },
          FINGERPRINT_AUTO_LABEL,
        );

        for (const row of finalCardRows) {
          const payload = (row.payload ?? {}) as Record<string, unknown>;
          const uid = normalizeCredentialUid(payload.uid);
          const name = credentialDisplayName(payload, CARD_AUTO_LABEL);
          if (uid && name) cardLabels.set(uid, name);
        }
        for (const row of finalFingerprintRows) {
          const payload = (row.payload ?? {}) as Record<string, unknown>;
          const id = Number(payload.sensorTemplateId);
          const name = credentialDisplayName(payload, FINGERPRINT_AUTO_LABEL);
          if (Number.isInteger(id) && id >= 1 && id <= 127 && name) {
            fingerprintLabels.set(id, name);
          }
        }

        // A credential can be assigned to an account (profiles) or straight to a
        // tenancy, because "Add user" creates the tenancy first and Manage
        // Fingerprints lists unclaimed tenancies as people too. Resolving only
        // profiles marked a permitted tenant's finger as revoked, which put
        // every slot (1..127) on the deny-list and refused a valid finger.
        const entranceMatches = (payload: Record<string, unknown>): boolean =>
          !payload.entranceId || payload.entranceId === entranceId;

        const assignedIds = [...new Set(
          [...finalFingerprintRows, ...finalCardRows, ...proximityRows]
            .map((row) => String(((row.payload ?? {}) as Record<string, unknown>).assignedUserId ?? ''))
            .filter((value) => value.length > 0),
        )];

        const profilesById = new Map<string, { status: unknown; tenantId: string }>();
        const tenantIds = new Set<string>();
        // Lookup failures must never suppress the policy. When the assignee or
        // tenancy state cannot be resolved the credential is denied (fail
        // closed), while every unrelated credential still gets a decision.
        let assigneeLookupFailed = false;
        let tenancyLookupFailed = false;

        if (assignedIds.length > 0) {
          // assignedUserId can be a profile uuid or a tenancy id (ten_...).
          // profiles.id is a uuid column, so sending the tenancy ids there made
          // Postgres fail the whole heartbeat with 22P02 on every beat. Only
          // UUID-shaped assignees are looked up as profiles; the rest are
          // resolved below through app_records.record_id, which is text.
          const profileIds = assignedIds.filter(isUuid);
          if (profileIds.length > 0) {
            const { data: profiles, error: profilesError } = await admin
              .from('profiles')
              .select('id,status,tenant_id')
              .in('id', profileIds);

            if (profilesError) {
              // Send the policy anyway. Throwing here omitted accessPolicy, which
              // left the controller with its previous (possibly empty) deny-list
              // and made a revoked fingerprint unlock. Fail closed for assigned
              // credentials instead; unassigned controller imports keep working.
              console.error('Credential assignee lookup failed:', profilesError);
              assigneeLookupFailed = true;
            }

            for (const row of profiles ?? []) {
              const record = row as { id: string; status?: string | null; tenant_id?: string | null };
              const tenantId = String(record.tenant_id ?? '');
              if (tenantId) tenantIds.add(tenantId);
              profilesById.set(String(record.id), { status: record.status, tenantId });
            }
          }
        }

        // An assignee with no profile row is a tenancy id (an unclaimed tenancy,
        // or a credential linked to the tenancy rather than to its account).
        const directTenantIds = assignedIds.filter((id) => !profilesById.has(id));
        for (const id of directTenantIds) tenantIds.add(id);

        const tenantPayloads = new Map<string, Record<string, unknown>>();
        if (tenantIds.size > 0) {
          const { data: tenantRows, error: tenantError } = await admin
            .from('app_records')
            .select('record_id,payload')
            .eq('collection_name', 'tenants')
            .in('record_id', [...tenantIds]);

          if (tenantError) {
            // Same rule as the assignee lookup: keep the policy coming.
            console.error('Credential tenancy lookup failed:', tenantError);
            tenancyLookupFailed = true;
          }

          for (const row of tenantRows ?? []) {
            const payload = (row.payload ?? {}) as Record<string, unknown>;
            tenantPayloads.set(String(row.record_id), payload);
          }
        }

        const assigneeHasAccess = (id: string): boolean => {
          const profile = profilesById.get(id);
          if (profile) {
            if (!isActiveStatus(profile.status)) return false;
            if (profile.tenantId) {
              // An unresolvable tenancy is not proof of an active grant.
              if (tenancyLookupFailed) return false;
              const tenantPayload = tenantPayloads.get(profile.tenantId);
              // Status and the configured window both decide. A tenancy that is
              // still marked active but whose end date has passed is expired.
              if (tenantPayload && !tenantAccessOpen(tenantPayload)) return false;
            }
            return true;
          }
          // An unknown tenancy (deleted, never created) is not an active grant.
          const tenantPayload = tenantPayloads.get(id);
          return !!tenantPayload && tenantAccessOpen(tenantPayload);
        };
        const activeSubjectIds = new Set<string>();
        for (const id of assignedIds) {
          if (assigneeHasAccess(id)) activeSubjectIds.add(id);
        }

        if (assigneeLookupFailed) {
          console.warn('Credential policy degraded: assignee status unresolved', {
            deviceId,
            entranceId,
            assigned: assignedIds.length,
          });
        }

        // Proximity rows whose owner no longer exists (deleted profile and no
        // matching tenancy) are orphaned. Remove them from the database and mark
        // the BLE identity deleted so the controller bond/NVS copy is erased by
        // the automatic cleanup queue. Skipped when a lookup failed so a
        // transient database error can never delete a live phone.
        if (!assigneeLookupFailed && !tenancyLookupFailed) {
          const orphanProximityRows = proximityRows.filter((row) => {
            const payload = (row.payload ?? {}) as Record<string, unknown>;
            const assigned = String(payload.assignedUserId ?? '').trim();
            if (!assigned) return false;
            return !profilesById.has(assigned) && !tenantPayloads.has(assigned);
          });
          if (orphanProximityRows.length > 0) {
            const orphanIds = orphanProximityRows.map((row) => {
              const payload = (row.payload ?? {}) as Record<string, unknown>;
              return normalizeBleId(payload.bleAddress ?? payload.bleId ?? payload.irk);
            }).filter((id) => id.length >= 4);
            const orphanRowIds = orphanProximityRows.map((row) => row.record_id);
            const { error: orphanDeleteError } = await admin
              .from("app_records")
              .delete()
              .eq("collection_name", "proximityCredentials")
              .in("record_id", orphanRowIds);
            if (orphanDeleteError) {
              console.error("Orphan proximity cleanup failed:", orphanDeleteError);
            } else {
              proximityRows = proximityRows.filter((row) => !orphanRowIds.includes(row.record_id));
              for (const id of orphanIds) tombstones.proximity.add(id);
              if (tombstonesUsable && orphanIds.length > 0) {
                const { error: markerError } = await admin
                  .from("app_records")
                  .update({
                    payload: {
                      ...(entranceRecord?.payload ?? {}),
                      deletedProximityIds: [...tombstones.proximity],
                    },
                    updated_at: nowIso,
                  })
                  .eq("collection_name", "entrances")
                  .eq("record_id", entranceId);
                if (markerError) console.error("Orphan proximity marker write failed:", markerError);
              }
              console.log("Removed orphaned proximity credentials for deleted users:", {
                deviceId,
                ids: orphanIds,
              });
            }
          }
        }

        // Strict authorization: only credentials that exist in the active/enrolled
        // list AND belong to an active, non-revoked person (or are unassigned but
        // enabled) may unlock. Everything else — deleted, disabled, revoked,
        // orphaned or never-listed slots — is explicitly disabled so a stale
        // template in sensor memory cannot open the door.
        //
        // Revocation wins over any duplicate copy. A card or slot can exist as a
        // controller import and as a dashboard row; if ANY copy is switched off,
        // suspended by an access revoke or owned by a revoked person, the physical
        // credential stays denied even when another copy still says enabled. This
        // is what stops a revoked fingerprint from unlocking through a stale
        // duplicate row that the de-duplicator kept.
        const disabledFingerprintSlots = new Set<number>();
        const disabledCardUids = new Set<string>();
        const activeFingerprintSlots = new Set<number>();
        const activeCardUids = new Set<string>();

        for (const row of fingerprintRows) {
          const payload = (row.payload ?? {}) as Record<string, unknown>;
          const id = Number(payload.sensorTemplateId);
          if (!Number.isInteger(id) || id < 1 || id > 127) continue;
          if (!entranceMatches(payload)) continue;
          const assignedUserId = String(payload.assignedUserId ?? '');
          const assigneeRevoked = Boolean(assignedUserId) && !activeSubjectIds.has(assignedUserId);
          if (assigneeRevoked) {
            revokedFingerprintSlots.add(id);
            disabledFingerprintSlots.add(id);
            continue;
          }
          if (payload.enabled === false) {
            disabledFingerprintSlots.add(id);
            if (payload.suspendedForAccess === true) revokedFingerprintSlots.add(id);
          }
        }

        for (const row of finalFingerprintRows) {
          const payload = (row.payload ?? {}) as Record<string, unknown>;
          const id = Number(payload.sensorTemplateId);
          if (!Number.isInteger(id) || id < 1 || id > 127) continue;
          if (!entranceMatches(payload)) continue;
          if (disabledFingerprintSlots.has(id) || payload.enabled === false) continue;
          const assignedUserId = String(payload.assignedUserId ?? '');
          if (assignedUserId && !activeSubjectIds.has(assignedUserId)) continue;
          activeFingerprintSlots.add(id);
        }

        for (const row of cardRows) {
          const payload = (row.payload ?? {}) as Record<string, unknown>;
          if (!entranceMatches(payload)) continue;
          const uid = normalizeCredentialUid(payload.uid);
          if (!uid) continue;
          const assignedUserId = String(payload.assignedUserId ?? '');
          const assigneeRevoked = Boolean(assignedUserId) && !activeSubjectIds.has(assignedUserId);
          if (assigneeRevoked || payload.enabled === false) {
            disabledCardUids.add(uid);
            if (assigneeRevoked || payload.suspendedForAccess === true) revokedCardUids.add(uid);
          }
        }

        for (const row of finalCardRows) {
          const payload = (row.payload ?? {}) as Record<string, unknown>;
          if (!entranceMatches(payload)) continue;
          if (payload.enabled === false) continue;
          const uid = normalizeCredentialUid(payload.uid);
          if (!uid || disabledCardUids.has(uid)) continue;
          const assignedUserId = String(payload.assignedUserId ?? '');
          if (assignedUserId && !activeSubjectIds.has(assignedUserId)) continue;
          activeCardUids.add(uid);
        }

        // Backfill a missing IRK onto an existing enrolled phone, and repair a
        // missing row from controller inventory only when the phone matches a
        // completed enroll-proximity command or a pairing link. The NimBLE bond
        // store can hold stale or non-enrolled phones, so unmatched peers are
        // still ignored and cannot create phantom rows.
        if (tombstonesUsable && inventory.proximity.length > 0) {
          const proximityRowIdsBeforeRepair = new Set(proximityRows.map((row) => row.record_id));
          await repairProximityCredentialsFromInventory(admin, {
            deviceId: String(deviceId),
            ownerUid,
            entranceId,
            nowIso,
            inventoryProximity: inventory.proximity,
            tombstonedProximity: tombstones.proximity,
            profilesById,
            tenantPayloads,
            proximityRows,
          });
          // A repaired/created row can name an assignee that was not in the
          // first lookup. Resolve it now so the phone is active on this beat
          // instead of being sent as disabled for one beat.
          const newAssigneeIds = [...new Set(
            proximityRows
              .filter((row) => !proximityRowIdsBeforeRepair.has(row.record_id))
              .map((row) => String(((row.payload ?? {}) as Record<string, unknown>).assignedUserId ?? '').trim())
              .filter((id) => id.length > 0 && !profilesById.has(id) && !tenantPayloads.has(id)),
          )];
          if (newAssigneeIds.length > 0) {
            const newProfileIds = newAssigneeIds.filter(isUuid);
            if (newProfileIds.length > 0) {
              const { data: newProfiles, error: newProfilesError } = await admin
                .from('profiles')
                .select('id,status,tenant_id')
                .in('id', newProfileIds);
              if (newProfilesError) {
                console.error('Repaired assignee profile lookup failed:', newProfilesError);
                assigneeLookupFailed = true;
              }
              for (const row of newProfiles ?? []) {
                const record = row as { id: string; status?: string | null; tenant_id?: string | null };
                const profileTenantId = String(record.tenant_id ?? '');
                profilesById.set(String(record.id), { status: record.status, tenantId: profileTenantId });
              }
            }
            const newTenantIds = new Set<string>(
              newAssigneeIds.filter((id) => !profilesById.has(id)),
            );
            for (const profile of profilesById.values()) {
              if (profile.tenantId) newTenantIds.add(profile.tenantId);
            }
            const missingTenantIds = [...newTenantIds].filter((id) => !tenantPayloads.has(id));
            if (missingTenantIds.length > 0) {
              const { data: newTenants, error: newTenantsError } = await admin
                .from('app_records')
                .select('record_id,payload')
                .eq('collection_name', 'tenants')
                .in('record_id', missingTenantIds);
              if (newTenantsError) {
                console.error('Repaired assignee tenancy lookup failed:', newTenantsError);
                tenancyLookupFailed = true;
              }
              for (const row of newTenants ?? []) {
                tenantPayloads.set(String(row.record_id), (row.payload ?? {}) as Record<string, unknown>);
              }
            }
            for (const id of newAssigneeIds) {
              if (assigneeHasAccess(id)) activeSubjectIds.add(id);
            }
          }
        }

        // Bluetooth proximity: only rows that are enabled and belong to an active
        // person are sent to the controller. Revoked, disabled and unregistered
        // phones are simply absent from activeProximity, so the controller ignores
        // them while scanning.
        for (const row of proximityRows) {
          const payload = (row.payload ?? {}) as Record<string, unknown>;
          if (!entranceMatches(payload)) continue;
          const id = normalizeBleId(payload.bleAddress ?? payload.bleId ?? payload.irk);
          if (!id) continue;
          const label = credentialDisplayName(payload, /^Bluetooth\b/i);
          if (label) proximityLabels.set(id, label);
          const irk = String(payload.irk ?? '').trim().toUpperCase().replace(/[^0-9A-F]/g, '');
          if (/^[0-9A-F]{32}$/.test(irk)) proximityIrkById.set(id, irk);
          const assignedUserId = String(payload.assignedUserId ?? '');
          const assigneeRevoked = Boolean(assignedUserId) && !activeSubjectIds.has(assignedUserId);
          if (assigneeRevoked || payload.enabled === false) {
            disabledProximityIds.add(id);
            continue;
          }
          activeProximityIds.add(id);
        }
        for (const id of disabledProximityIds) activeProximityIds.delete(id);

        // A permanently deleted card must be refused by the controller even when
        // its local allow-list still holds the UID (for example because a delete
        // command was lost). The deny-list is authoritative on the device, but a
        // deleted credential is NOT a revoked one: a later scan is an unknown
        // credential and must be logged as "Denied". Keeping it out of the
        // revoked sets prevents a stale "Revoked" row from an earlier
        // revocation surviving the permanent delete and reconcile.
        for (const uid of tombstones.cards) {
          disabledCardUids.add(uid);
          revokedCardUids.delete(uid);
          activeCardUids.delete(uid);
          tombstonedCardUids.add(uid);
        }
        for (const slot of tombstones.fingerprints) {
          disabledFingerprintSlots.add(slot);
          revokedFingerprintSlots.delete(slot);
          activeFingerprintSlots.delete(slot);
          tombstonedFingerprintSlots.add(slot);
        }
        // A deleted phone that the controller still reports in its inventory
        // must be denied at once, even inside the controller's recent-enrolment
        // grace window. Only IDs the controller still reports are added, so the
        // deny entry disappears after the cleanup command removes the peer.
        const inventoryProximityIds = new Set(inventory.proximity.map((peer) => peer.id));
        for (const id of tombstones.proximity) {
          if (!inventoryProximityIds.has(id)) continue;
          disabledProximityIds.add(id);
          activeProximityIds.delete(id);
        }

        // A credential enrolled by this very beat has no database row yet (the
        // dashboard writes it as soon as it sees the acknowledgement). Excluding
        // it here keeps the just-stored template out of the deny-list for the
        // one beat before that row exists, so the first scan already unlocks.
        for (const uid of justEnrolledCards) {
          disabledCardUids.delete(uid);
          revokedCardUids.delete(uid);
          activeCardUids.add(uid);
        }
        for (const slot of justEnrolledFingerprints) {
          disabledFingerprintSlots.delete(slot);
          revokedFingerprintSlots.delete(slot);
          activeFingerprintSlots.add(slot);
        }

        // A card the backend knows about but does not permit must be on the
        // deny-list, not merely absent from allowedCards. Otherwise a copy the
        // controller already holds in NVS (locally enrolled, assigned to another
        // entrance, or revoked through a duplicate row) would still open the
        // door. activeCardUids is the only grant list.
        const knownCardUids = new Set<string>();
        for (const row of [...cardRows, ...finalCardRows]) {
          const uid = normalizeCredentialUid(row.payload?.uid);
          if (uid) knownCardUids.add(uid);
        }
        for (const uid of knownCardUids) {
          if (!activeCardUids.has(uid)) disabledCardUids.add(uid);
        }

        disabledCards = [...disabledCardUids];
        disabledFingerprints = [];
        for (let slot = 1; slot <= 127; slot += 1) {
          if (!activeFingerprintSlots.has(slot) || disabledFingerprintSlots.has(slot)) {
            disabledFingerprints.push(slot);
          }
        }
        allowedCards = [...activeCardUids];

        disabledCards = [...new Set(disabledCards)];
        disabledFingerprints = [...new Set(disabledFingerprints)];
        allowedCards = [...new Set(allowedCards)];

        // Enabled rows that were all judged inactive means the assignee state
        // could not be resolved (a data problem, not a policy). Surface it
        // instead of silently denying every enrolled finger.
        if (finalFingerprintRows.length > 0 && activeFingerprintSlots.size === 0) {
          console.warn('Credential policy disabled every fingerprint slot:', {
            deviceId,
            entranceId,
            rows: finalFingerprintRows.length,
            assignees: assignedIds.length,
            activeAssignees: activeSubjectIds.size,
          });
        }

        // Deletions (a user delete, or a card/fingerprint delete) leave markers
        // on the entrance. Any marker whose credential the controller still holds
        // is queued for deletion here as well, so a cleanup that was requested
        // while the controller was offline finishes by itself instead of leaving
        // a ghost that needs a manual reconcile. Skipped when the markers could
        // not be read, so a degraded beat never deletes a live credential.
        if (tombstonesUsable) {
          // Best-effort housekeeping for a later beat: it only queues delete
          // commands, so the response must not wait for its read and insert.
          runAfterReply(
            queueTombstonedHardwareCleanup(admin, {
              deviceId: String(deviceId),
              ownerUid,
              entranceId,
              nowIso,
              tombstones,
              inventory: readInventory(body.inventory),
              capabilities: (updatedDevice.capabilities ?? {}) as Record<string, unknown>,
            }).catch((cleanupError) =>
              console.error('Automatic credential cleanup failed:', cleanupError)
            ),
          );
        }

        credentialPolicyOk = true;
      } catch (policyError) {
        // Credential policy, inventory import and tombstones are enhancements.
        // A query outage or a malformed stored row must never stop the
        // controller from receiving its pending command or its
        // acknowledgement, so degrade instead of failing the beat. Omitting
        // accessPolicy leaves the controller's previous deny-list in place,
        // which is safer than sending it an empty one.
        console.error("Credential policy refresh failed:", policyError);
        credentialPolicyOk = false;
        disabledCards = [];
        disabledFingerprints = [];
        allowedCards = [];
        revokedCardUids.clear();
        revokedFingerprintSlots.clear();
        tombstonedCardUids.clear();
        tombstonedFingerprintSlots.clear();
        proximityLabels.clear();
        activeProximityIds.clear();
        disabledProximityIds.clear();
      }
    }

    // RFID/fingerprint decisions made on the controller are batched in the
    // heartbeat. Upsert by deterministic event ID so a retried heartbeat never
    // duplicates a log entry.
    const parsedAccessEvents = readAccessEvents(
      body.accessEvents ?? body.events ?? body.accessLog ?? body.access_log ?? body.logs,
      String(deviceId),
    );
    const localAccessEvents = parsedAccessEvents.some((event) => event.credentialType === "exit")
      ? parsedAccessEvents
      : [...parsedAccessEvents, ...readExitTrigger(body, String(deviceId))];
    let storedEventCount = 0;

    if (localAccessEvents.length > 0) {
      if (!ownerUid) {
        // Without an owner the row would be invisible to every signed-in
        // account, so surface the misconfiguration instead of dropping it.
        console.error("Access event(s) received for a controller with no owner:", deviceId);
      } else {
        const eventEntranceId =
          typeof updatedDevice.entranceId === "string" && updatedDevice.entranceId
            ? updatedDevice.entranceId
            : (entranceId ?? "");
        let entranceName =
          typeof updatedDevice.entranceName === "string" && updatedDevice.entranceName
            ? updatedDevice.entranceName
            : "Entrance";

        if (eventEntranceId) {
          const { data: entranceRecord } = await admin
            .from("app_records")
            .select("payload")
            .eq("collection_name", "entrances")
            .eq("record_id", eventEntranceId)
            .maybeSingle();

          const entrancePayload = (entranceRecord?.payload ?? null) as Record<string, unknown> | null;
          if (entrancePayload && typeof entrancePayload.name === "string") {
            entranceName = entrancePayload.name;
          }
        }

        // A batched heartbeat can repeat an exit press in two fields. Upserting
        // the same record ID twice in one statement fails, so collapse first.
        const uniqueEvents = [...new Map(localAccessEvents.map((event) => [event.eventId, event])).values()];

        const rows = uniqueEvents.map((event) => {
          const eventUid = normalizeCredentialUid(event.credentialReference);
          const eventSlot = Number(event.credentialReference);
          // The controller decides grant/deny locally. A credential the backend
          // knows is revoked is labelled here so the log can say "Revoked"
          // instead of an ambiguous "Denied".
          // Check tombstoned/deleted cards first: deleted/reconciled credentials
          // should report as "denied", not "revoked".
          const isTombstonedCard = event.credentialType === "rfid" &&
            (eventUid && tombstonedCardUids.has(eventUid));
          const isTombstonedFingerprint = event.credentialType === "fingerprint" &&
            (Number.isInteger(eventSlot) && tombstonedFingerprintSlots.has(eventSlot));

          // A credential that was permanently deleted or reconciled reports as "denied"
          // so the Access Log shows "Denied" instead of "Revoked".
          const isRevokedInBackend = event.result === "denied" &&
            (event.credentialType === "rfid"
              ? revokedCardUids.has(eventUid)
              : event.credentialType === "fingerprint" &&
                Number.isInteger(eventSlot) &&
                revokedFingerprintSlots.has(eventSlot));

          // Priority: tombstoned/deleted → denied, then backend revoked → revoked, otherwise the event result
          const finalResult = isTombstonedCard || isTombstonedFingerprint
            ? "denied"
            : isRevokedInBackend
              ? "revoked"
              : event.result;

          return {
            collection_name: "accessEvents",
            record_id: event.eventId,
            owner_uid: ownerUid,
            entrance_id: eventEntranceId,
            payload: {
              eventId: event.eventId,
              deviceId,
              entranceId: eventEntranceId,
              entranceName,
              userId: null,
              userName: event.credentialType === "exit"
                ? "Exit Button"
                : event.credentialType === "rfid"
                  ? (cardLabels.get(normalizeCredentialUid(event.credentialReference)) ??
                    `Card ${event.credentialReference}`)
                  : event.credentialType === "proximity"
                    ? (proximityLabels.get(normalizeBleId(event.credentialReference)) ??
                      `Bluetooth ${event.credentialReference}`)
                    : (fingerprintLabels.get(Number(event.credentialReference)) ??
                      `Fingerprint ${event.credentialReference}`),
              credentialType: event.credentialType,
              credentialReference: event.credentialReference,
              eventType: "access",
              result: finalResult,
              timestamp: event.timestamp,
              source: "device",
              controllerId: deviceId,
              note: event.credentialType === "exit"
                ? "Push exit button (GPIO 3) pressed — relay released at the controller"
                : finalResult === "denied"
                  ? "Denied credential — access refused at the controller"
                  : finalResult === "revoked"
                    ? "Revoked credential — access refused at the controller"
                    : event.result === "granted"
                      ? "Granted at the controller"
                      : "Rejected at the controller",
              isDemo: false,
            },
            updated_at: nowIso,
          };
        });

        const { error: eventError } = await admin
          .from("app_records")
          .upsert(rows, { onConflict: "collection_name,record_id", ignoreDuplicates: true });

        if (eventError) {
          console.error("Access event insert failed:", eventError, {
            deviceId,
            rows: rows.length,
          });
        } else {
          storedEventCount = rows.length;
          if (uniqueEvents.some((event) => event.credentialType === "exit")) {
            console.log("Push exit button press stored:", {
              deviceId,
              eventIds: uniqueEvents
                .filter((event) => event.credentialType === "exit")
                .map((event) => event.eventId),
            });
          }
        }
      }
    }

    let acknowledgementAccepted = false;
    const ack = body.acknowledgement;

    if (ack && typeof ack === "object" && !Array.isArray(ack)) {
      const a = ack as Record<string, unknown>;
      const commandId = a.commandId;
      const nonce = a.deliveryNonce;
      const result = a.result;
      const commandType = String(a.commandType ?? "remote-unlock");

      const credentialCommandTypes = new Set([
        "enroll-rfid",
        "enroll-fingerprint",
        "delete-rfid",
        "delete-fingerprint",
        "clear-rfid",
        "clear-fingerprint",
        "enroll-proximity",
        "delete-proximity",
        "clear-proximity",
      ]);
      const isEnrollment = commandType === "enroll-rfid" ||
        commandType === "enroll-fingerprint" ||
        commandType === "enroll-proximity";
      const isCredentialCommand = credentialCommandTypes.has(commandType);

      const collection = isCredentialCommand ? "enrollmentCommands" : "unlockCommands";

      if (
        validId(commandId) &&
        typeof nonce === "string" &&
        nonce.length >= 20 &&
        (result === "success" || result === "failed")
      ) {
        const { data: commandRecord, error: commandReadError } = await admin
          .from("app_records")
          .select("payload,owner_uid,entrance_id")
          .eq("collection_name", collection)
          .eq("record_id", commandId)
          .maybeSingle();

        if (commandReadError) {
          console.error("Acknowledgement command lookup failed:", commandReadError);
          return reply({ error: "Acknowledgement lookup failed" }, 500);
        }

        const command = (commandRecord?.payload ?? null) as Record<string, unknown> | null;
        const expiry = Date.parse(String(command?.expiresAt ?? ""));

        const validAck = !!command &&
          command.deviceId === deviceId &&
          command.status === "pending" &&
          typeof command.deliveredAt === "string" &&
          typeof command.deliveryNonce === "string" &&
          safeEqual(command.deliveryNonce, nonce) &&
          (!isCredentialCommand || command.commandType === commandType);
        // The controller may finish the BLE bond just after the command TTL.
        // A successful proximity acknowledgement is still the real pairing
        // result, so accept it instead of dropping its IRK.
        const lateProximitySuccess = validAck &&
          commandType === "enroll-proximity" &&
          result === "success" &&
          !(Number.isFinite(expiry) && expiry > now.getTime());
        const completedProximityRetry = !!command &&
          command.deviceId === deviceId &&
          command.commandType === "enroll-proximity" &&
          command.status === "completed" &&
          typeof command.deliveredAt === "string" &&
          typeof command.deliveryNonce === "string" &&
          safeEqual(command.deliveryNonce, nonce) &&
          result === "success";

        if (validAck && ((Number.isFinite(expiry) && expiry > now.getTime()) || lateProximitySuccess)) {
          const uid = typeof a.uid === "string"
            ? a.uid.trim().toUpperCase().slice(0, 40)
            : "";
          const bleAddress = typeof a.bleAddress === "string"
            ? a.bleAddress.trim().toUpperCase().slice(0, 64)
            : "";
          const irkRaw = typeof a.irk === "string"
            ? a.irk.trim().toUpperCase().replace(/[^0-9A-F]/g, "")
            : "";
          const irk = /^[0-9A-F]{32}$/.test(irkRaw) ? irkRaw : "";

          const templateId = Number(a.sensorTemplateId);
          const validTemplateId = Number.isInteger(templateId) &&
            templateId >= 1 && templateId <= 127;

          if (
            isEnrollment &&
            result === "success" &&
            (
              (commandType === "enroll-rfid" && !/^[0-9A-F ]{4,40}$/.test(uid)) ||
              (commandType === "enroll-fingerprint" && !validTemplateId) ||
              (commandType === "enroll-proximity" && !/^[A-Za-z0-9:_-]{4,64}$/.test(bleAddress))
            )
          ) {
            return reply({ error: "Enrollment acknowledgement is missing a valid credential ID" }, 400);
          }

          const relayMs = Number(a.relayMs ?? 0);

          const updatedCommand: Record<string, unknown> = {
            ...command,
            status: isCredentialCommand
              ? (result === "success" ? "completed" : "failed")
              : (result === "success" ? "acknowledged" : "failed"),
            result: result === "success" ? "success" : "device-error",
            acknowledgedAt: nowIso,
            errorCode: result === "success"
              ? null
              : String(a.errorCode ?? "device-rejected").slice(0, 80),
          };

          if (isEnrollment && result === "success") {
            if (commandType === "enroll-rfid") updatedCommand.uid = uid;
            if (commandType === "enroll-fingerprint") {
              updatedCommand.sensorTemplateId = templateId;
            }
            if (commandType === "enroll-proximity") {
              updatedCommand.bleAddress = bleAddress;
              if (irk) updatedCommand.irk = irk;
            }
          } else if (!isCredentialCommand) {
            updatedCommand.relayMs = Number.isFinite(relayMs)
              ? Math.min(Math.max(relayMs, 0), 20000)
              : 0;
          }

          const { data: changed, error: ackUpdateError } = await admin
            .from("app_records")
            .update({ payload: updatedCommand, updated_at: nowIso })
            .eq("collection_name", collection)
            .eq("record_id", commandId)
            .filter("payload->>status", "eq", "pending")
            .filter("payload->>deliveryNonce", "eq", nonce)
            .select("record_id")
            .maybeSingle();

          if (ackUpdateError) {
            console.error("Acknowledgement update failed:", ackUpdateError);
            return reply({ error: "Acknowledgement update failed" }, 500);
          }

          acknowledgementAccepted = !!changed;
          if (
            acknowledgementAccepted &&
            commandType === "enroll-proximity" &&
            result === "success"
          ) {
            try {
              await saveProximityCredentialFromAck(admin, {
                commandRow: commandRecord as { owner_uid?: unknown; entrance_id?: unknown } | null,
                command: updatedCommand,
                bleAddress,
                irk,
                nowIso,
                deviceOwnerUid: ownerUid,
              });
            } catch (saveError) {
              console.error("Proximity credential save from heartbeat failed:", saveError);
            }
          }
        } else if (validAck) {
          const expiredCommand = {
            ...command,
            status: "expired",
            result: "timeout",
            errorCode: "command-expired",
          };

          await admin
            .from("app_records")
            .update({ payload: expiredCommand, updated_at: nowIso })
            .eq("collection_name", collection)
            .eq("record_id", commandId)
            .filter("payload->>status", "eq", "pending")
            .filter("payload->>deliveryNonce", "eq", nonce);
        } else if (completedProximityRetry) {
          // Repair a credential row lost after the command was marked complete
          // (for example the function stopped between command update and save).
          // Only fills a missing row or missing IRK; existing settings stay.
          const retryBleAddress = typeof a.bleAddress === "string"
            ? a.bleAddress.trim().toUpperCase().slice(0, 64)
            : "";
          const retryIrkRaw = typeof a.irk === "string"
            ? a.irk.trim().toUpperCase().replace(/[^0-9A-F]/g, "")
            : "";
          const retryIrk = /^[0-9A-F]{32}$/.test(retryIrkRaw) ? retryIrkRaw : "";
          if (/^[A-Za-z0-9:_-]{4,64}$/.test(retryBleAddress)) {
            try {
              await saveProximityCredentialFromAck(admin, {
                commandRow: commandRecord as { owner_uid?: unknown; entrance_id?: unknown } | null,
                command,
                bleAddress: retryBleAddress,
                irk: retryIrk,
                nowIso,
                deviceOwnerUid: ownerUid,
                repairOnly: true,
              });
              acknowledgementAccepted = true;
            } catch (saveError) {
              console.error("Proximity credential retry repair failed:", saveError);
            }
          }
        }
      }
    }

    const deviceUpdateError = await deviceUpdate;
    if (deviceUpdateError) {
      // Status/telemetry is informative only: a write failure (a transient
      // outage, a locked row) must not keep the controller from polling for the
      // command it is waiting on.
      console.error("Controller heartbeat update failed:", deviceUpdateError);
    }

    return reply({
      success: true,
      deviceId,
      status: "online",
      serverTime: nowIso,
      // Advertised so firmware can keep its own polling cadence in sync with
      // the online window the website uses.
      heartbeatIntervalMs: 30_000,
      // Commands are handed out in the heartbeat response, so this interval is
      // the floor on remote-unlock latency. One second keeps a tap feeling
      // immediate without hammering the function.
      // The controller sleeps this long between beats while idle, so this is
      // the floor on tap-to-relay latency. 250 ms halves the worst-case wait of
      // the previous 500 ms cadence; the command query already runs in parallel
      // with the rest of the beat, so the extra beats stay cheap.
      commandPollIntervalMs: 250,
      onlineWindowMs: 90_000,
      // The configured release time, echoed on every beat so firmware can apply
      // an edited value without waiting for the next command. It is the same
      // value the backend stamps into remote-unlock commands.
      unlockDurationMs: (() => {
        const configured = Number(updatedDevice.unlockDurationMs ?? 3000);
        // Same normalisation the remote-unlock command uses (round + clamp), so
        // the value echoed for local unlocks can never differ from the one the
        // controller receives with a command: a non-integer stored value used to
        // fall back to 3000 here while the command carried the rounded value.
        return Number.isFinite(configured)
          ? Math.min(Math.max(Math.round(configured), 500), 20_000)
          : 3000;
      })(),
      maxUnlockDurationMs: 20_000,
      // Party Mode: while true the firmware holds the relay released and skips
      // its auto-relock countdown. It rides on every beat, so turning it off in
      // the website re-locks the door within one heartbeat.
      partyMode: updatedDevice.partyMode === true,
      proximityRssiThreshold: (() => {
        const configured = Number(updatedDevice.proximityRssiThreshold ?? -77);
        return Number.isFinite(configured)
          ? Math.min(-30, Math.max(-90, Math.round(configured)))
          : -77;
      })(),
      proximityCooldownMs: (() => {
        const configured = Number(updatedDevice.proximityCooldownMs ?? 30000);
        return Number.isFinite(configured)
          ? Math.min(300000, Math.max(5000, Math.round(configured)))
          : 30000;
      })(),
      acknowledgementAccepted,
      // Version marker plus the number of access rows committed by this beat.
      // A manual probe can confirm which edge build answered and whether an
      // exit press was actually written.
      exitIngestion: "v2",
      accessEventsStored: storedEventCount,
      // True only while this controller runs the named enrollment and that
      // command was cancelled (or replaced) on the website.
      enrollmentCancel: enrollmentCancelled,
      command: commandForDevice,
      ...(credentialPolicyOk
        ? {
          accessPolicy: {
            disabledCards: disabledCards.join(","),
            disabledFingerprints: disabledFingerprints.join(","),
            // The controller adds these UIDs to its local allow-list. Without
            // it a card created in the website was read (and logged) but denied
            // because the firmware only accepts cards in its NVS list.
            allowedCards: allowedCards.join(","),
            activeProximity: [...activeProximityIds].join(","),
            disabledProximity: [...disabledProximityIds].join(","),
            proximityIrks: [...proximityIrkById.entries()]
              .map(([id, irk]) => `${id}=${irk}`)
              .join(","),
          },
        }
        : {}),
    });
  } catch (error) {
    console.error("Device heartbeat error:", error);
    return reply({ error: "Internal server error" }, 500);
  }
});
