import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SERVICE_UUID = "12345678-1234-1234-1234-1234567890AB";
const CHARACTERISTIC_UUID = "12345678-1234-1234-1234-1234567890AC";
// Keep the UI countdown and the controller window on the same duration.
const PAIRING_WINDOW_MS = 90_000;
// Extra time for the bond/IRK wait and acknowledgement after the window closes.
const PROXIMITY_COMMAND_TTL_MS = 120_000;

function reply(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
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

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

const UTC_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: string): boolean => UTC_PATTERN.test(value);

const validToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{20,120}$/.test(value);

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{3,80}$/.test(value);

const normalizeBleId = (value: unknown): string =>
  String(value ?? "").trim().toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 64);

const displayBleAddress = (value: unknown): string =>
  String(value ?? "").trim().toUpperCase().slice(0, 64);

class PairingError extends Error {
  constructor(message: string, readonly status = 400, readonly code = "pairing-failed") {
    super(message);
  }
}

type Row = { record_id: string; owner_uid: string | null; payload: Record<string, unknown> | null };

function isActiveStatus(value: unknown): boolean {
  const status = String(value ?? "active").trim().toLowerCase();
  return status === "" || status === "active" || status === "enabled" || status === "approved";
}

function tenantAccessOpen(payload: Record<string, unknown> | null): boolean {
  if (!payload) return false;
  if (!isActiveStatus(payload.status)) return false;
  const validFrom = Date.parse(String(payload.validFrom ?? ""));
  if (Number.isFinite(validFrom) && validFrom > Date.now() + 60_000) return false;
  if (payload.noExpiry === true) return true;
  const validUntil = Date.parse(String(payload.validUntil ?? ""));
  return !Number.isFinite(validUntil) || validUntil > Date.now();
}

async function findLinkByToken(admin: SupabaseClient, token: string): Promise<Row> {
  const tokenHash = await sha256(token);
  const { data, error } = await admin
    .from("app_records")
    .select("record_id,owner_uid,payload")
    .eq("collection_name", "proximityEnrollLinks")
    .filter("payload->>tokenHash", "eq", tokenHash)
    .limit(1);

  if (error) {
    console.error("Pairing link lookup failed:", error);
    throw new PairingError("Could not verify this pairing link.", 500, "lookup-failed");
  }
  const row = (data?.[0] ?? null) as Row | null;
  if (!row?.payload) {
    throw new PairingError("This pairing link was not found.", 404, "not-found");
  }
  return row;
}

function activeLink(row: Row): Record<string, unknown> {
  const link = row.payload ?? {};
  if (link.status === "consumed") {
    throw new PairingError("This pairing link has already been used.", 410, "used");
  }
  if (link.status === "cancelled") {
    throw new PairingError("This pairing link was cancelled.", 410, "cancelled");
  }
  if (link.status !== "active") {
    throw new PairingError("This pairing link is no longer active.", 410, "inactive");
  }
  const expiresAt = Date.parse(String(link.expiresAt ?? ""));
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new PairingError("This pairing link has expired. Ask the owner for a new link.", 410, "expired");
  }
  return link;
}

async function controllerOnline(
  admin: SupabaseClient,
  deviceId: string,
): Promise<{ device: Record<string, unknown>; online: boolean }> {
  const { data, error } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "devices")
    .eq("record_id", deviceId)
    .maybeSingle();
  if (error) {
    console.error("Pairing controller lookup failed:", error);
    throw new PairingError("Could not verify the controller.", 500, "device-lookup-failed");
  }
  const device = (data?.payload ?? null) as Record<string, unknown> | null;
  if (!device) {
    throw new PairingError("The controller for this link no longer exists.", 404, "controller-missing");
  }
  const lastSeen = Date.parse(String(device.lastSeen ?? ""));
  const age = Date.now() - lastSeen;
  const online =
    device.status === "online" &&
    Number.isFinite(lastSeen) &&
    age >= -15_000 &&
    age <= 90_000;
  return { device, online };
}

function pairingDetails(link: Record<string, unknown>, deviceId: string) {
  return {
    pairingCode: String(link.pairingCode ?? ""),
    bleName: `MH-Pair-${deviceId}`.slice(0, 28),
    serviceUuid: SERVICE_UUID,
    characteristicUuid: CHARACTERISTIC_UUID,
  };
}

// True only while the assignee still exists as an account or a tenancy.
// A deleted person must never receive a new credential on a retried link.
async function assigneeRecordExists(admin: SupabaseClient, id: string): Promise<boolean> {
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

async function assigneeActive(admin: SupabaseClient, assignedUserId: string): Promise<boolean> {
  if (!assignedUserId) return true;
  if (isUuid(assignedUserId)) {
    const { data: profile } = await admin
      .from("profiles")
      .select("id,status,tenant_id")
      .eq("id", assignedUserId)
      .maybeSingle();
    if (!profile || !isActiveStatus(profile.status)) return false;
    const tenantId = String(profile.tenant_id ?? "");
    if (!tenantId) return true;
    const { data: tenant } = await admin
      .from("app_records")
      .select("payload")
      .eq("collection_name", "tenants")
      .eq("record_id", tenantId)
      .maybeSingle();
    return tenantAccessOpen((tenant?.payload ?? null) as Record<string, unknown> | null);
  }
  const { data: tenant } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "tenants")
    .eq("record_id", assignedUserId)
    .maybeSingle();
  return tenantAccessOpen((tenant?.payload ?? null) as Record<string, unknown> | null);
}

// Cancel pending delete/clear proximity commands for this controller and phone
// that were queued before this fresh enrollment. A delete that was waiting for
// an offline controller must not run after the phone was paired again.
async function cancelStaleProximityDeletes(
  admin: SupabaseClient,
  deviceId: string,
  bleId: string,
  nowIso: string,
): Promise<void> {
  if (!validId(deviceId) || normalizeBleId(bleId).length < 4) return;
  const normalizedId = normalizeBleId(bleId);
  const { data, error } = await admin
    .from("app_records")
    .select("record_id,payload")
    .eq("collection_name", "enrollmentCommands")
    .filter("payload->>deviceId", "eq", deviceId)
    .filter("payload->>status", "eq", "pending")
    .limit(100);
  if (error) {
    console.error("Pairing stale delete lookup failed:", error);
    return;
  }
  const nowMs = Date.parse(nowIso);
  for (const commandRow of data ?? []) {
    const pending = (commandRow.payload ?? {}) as Record<string, unknown>;
    if (pending.deviceId !== deviceId || pending.status !== "pending") continue;
    const commandType = String(pending.commandType ?? "");
    let stale = false;
    if (commandType === "delete-proximity") {
      stale = normalizeBleId(pending.bleAddress ?? pending.bleId) === normalizedId;
    } else if (commandType === "clear-proximity") {
      const requestedMs = Date.parse(String(pending.requestedAt ?? ""));
      stale = Number.isFinite(nowMs) && Number.isFinite(requestedMs) && requestedMs <= nowMs;
    }
    if (!stale) continue;
    const { error: cancelError } = await admin
      .from("app_records")
      .update({
        payload: {
          ...pending,
          status: "cancelled",
          result: "cancelled",
          errorCode: "superseded-by-enrollment",
          cancelledAt: nowIso,
        },
        updated_at: nowIso,
      })
      .eq("collection_name", "enrollmentCommands")
      .eq("record_id", commandRow.record_id)
      .filter("payload->>status", "eq", "pending");
    if (cancelError) {
      console.error("Pairing stale delete cancel failed:", cancelError);
    }
  }
}

async function finalizeLink(
  admin: SupabaseClient,
  row: Row,
  link: Record<string, unknown>,
  command: Record<string, unknown> | null,
): Promise<Record<string, unknown> | null> {
  if (!command || command.status !== "completed") return null;
  const bleAddress = displayBleAddress(command.bleAddress);
  if (!/^[A-Za-z0-9:_-]{4,64}$/.test(bleAddress)) return null;
  if (command.deviceId !== link.deviceId) return null;
  const linkId = typeof link.linkId === "string" ? link.linkId : "";
  if (typeof command.linkId === "string" && command.linkId && linkId &&
      command.linkId !== linkId) return null;

  const nowIso = new Date().toISOString();
  const proximityId = `prox_${normalizeBleId(bleAddress)}`;
  const assignedUserId = typeof link.assignedUserId === "string" ? link.assignedUserId : "";
  if (assignedUserId && !(await assigneeRecordExists(admin, assignedUserId))) {
    throw new PairingError(
      "The person assigned to this pairing link no longer exists. Create a new link for an active user.",
      409,
      "assignee-inactive",
    );
  }
  const extendsAccess = await assigneeActive(admin, assignedUserId);
  const irkRaw = typeof command.irk === "string"
    ? command.irk.trim().toUpperCase().replace(/[^0-9A-F]/g, "")
    : "";
  // Keep an IRK already stored for this phone (for example from the heartbeat
  // inventory) when a repeat acknowledgement does not carry it again.
  const { data: existingRow } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "proximityCredentials")
    .eq("record_id", proximityId)
    .maybeSingle();
  const existing = (existingRow?.payload ?? null) as Record<string, unknown> | null;
  const existingIrkRaw = typeof existing?.irk === "string"
    ? existing.irk.trim().toUpperCase().replace(/[^0-9A-F]/g, "")
    : "";
  const irk = /^[0-9A-F]{32}$/.test(irkRaw)
    ? irkRaw
    : (/^[0-9A-F]{32}$/.test(existingIrkRaw) ? existingIrkRaw : undefined);
  const entranceId = String(link.entranceId ?? existing?.entranceId ?? "");
  const registeredAt = typeof existing?.registeredAt === "string" && existing.registeredAt
    ? existing.registeredAt
    : nowIso;
  const record: Record<string, unknown> = {
    proximityId,
    bleAddress,
    ...(irk ? { irk } : {}),
    label: String(link.label ?? link.assignedName ?? existing?.label ?? "Bluetooth Phone").slice(0, 80),
    assignedUserId: assignedUserId || null,
    assignedName: String(link.assignedName ?? existing?.assignedName ?? "Unassigned").slice(0, 120),
    role: String(link.role ?? existing?.role ?? "tenant"),
    entranceId,
    registeredAt,
    enabled: extendsAccess,
    suspendedForAccess: !extendsAccess,
    source: "device",
  };

  const commandDeviceId = String(command.deviceId ?? link.deviceId ?? "");
  let credentialOwnerUid: unknown = row.owner_uid;
  if (validId(commandDeviceId)) {
    const { data: deviceRow } = await admin
      .from("app_records")
      .select("owner_uid")
      .eq("collection_name", "devices")
      .eq("record_id", commandDeviceId)
      .maybeSingle();
    if (typeof deviceRow?.owner_uid === "string" && deviceRow.owner_uid) {
      credentialOwnerUid = deviceRow.owner_uid;
    }
  }
  const credentialWrite = await admin.from("app_records").upsert(
    {
      collection_name: "proximityCredentials",
      record_id: proximityId,
      owner_uid: credentialOwnerUid,
      entrance_id: entranceId || null,
      payload: record,
      updated_at: nowIso,
    },
    { onConflict: "collection_name,record_id" },
  );
  if (credentialWrite.error) {
    console.error("Pairing credential save failed:", credentialWrite.error);
    throw new PairingError("The phone paired, but saving it failed. Try again.", 500, "save-failed");
  }

  // Re-pairing a phone lifts its permanent-delete marker so the heartbeat
  // inventory may list it again.
  if (entranceId) {
    const normalizedId = normalizeBleId(bleAddress);
    const { data: entranceRow } = await admin
      .from("app_records")
      .select("payload")
      .eq("collection_name", "entrances")
      .eq("record_id", entranceId)
      .maybeSingle();
    const entrancePayload = (entranceRow?.payload ?? null) as Record<string, unknown> | null;
    const deleted = Array.isArray(entrancePayload?.deletedProximityIds)
      ? entrancePayload.deletedProximityIds.map((value) => normalizeBleId(value)).filter(Boolean)
      : [];
    const nextDeleted = deleted.filter((value) => value !== normalizedId);
    if (entrancePayload && nextDeleted.length !== deleted.length) {
      await admin
        .from("app_records")
        .update({
          payload: { ...entrancePayload, deletedProximityIds: nextDeleted },
          updated_at: nowIso,
        })
        .eq("collection_name", "entrances")
        .eq("record_id", entranceId);
    }
  }

  await cancelStaleProximityDeletes(
    admin,
    String(command.deviceId ?? link.deviceId ?? ""),
    bleAddress,
    nowIso,
  );

  const consumedPayload = {
    ...link,
    status: "consumed",
    consumedAt: nowIso,
    bleAddress,
    proximityId,
    commandId: String(command.commandId ?? link.commandId ?? ""),
    irk: irk ?? null,
  };
  const consumeUpdate = await admin
    .from("app_records")
    .update({ payload: consumedPayload, updated_at: nowIso })
    .eq("collection_name", "proximityEnrollLinks")
    .eq("record_id", row.record_id);
  if (consumeUpdate.error) {
    console.error("Pairing link consume failed:", consumeUpdate.error);
  }

  return {
    proximityId,
    bleAddress,
    label: record.label,
    assignedUserId: record.assignedUserId,
    assignedName: record.assignedName,
    entranceId: record.entranceId,
    enabled: record.enabled,
  };
}

async function readCommand(
  admin: SupabaseClient,
  commandId: string,
): Promise<Record<string, unknown> | null> {
  if (!validId(commandId)) return null;
  const { data, error } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "enrollmentCommands")
    .eq("record_id", commandId)
    .maybeSingle();
  if (error) {
    console.error("Pairing command lookup failed:", error);
    return null;
  }
  return (data?.payload ?? null) as Record<string, unknown> | null;
}

// Return the end of the actual controller pairing window, not the longer
// command TTL that also covers the acknowledgement grace period.
function pairingWindowDeadline(command: Record<string, unknown> | null): string {
  const stored = Date.parse(String(command?.pairingWindowExpiresAt ?? ""));
  if (Number.isFinite(stored)) return new Date(stored).toISOString();
  const delivered = Date.parse(String(command?.deliveredAt ?? ""));
  if (Number.isFinite(delivered)) {
    return new Date(delivered + PAIRING_WINDOW_MS).toISOString();
  }
  return new Date(Date.now() + PAIRING_WINDOW_MS).toISOString();
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ error: "POST required" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const secretKey = getSecretKey();
    if (!supabaseUrl || !secretKey) {
      console.error("Supabase function environment is incomplete.");
      return reply({ error: "Server configuration error" }, 500);
    }

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return reply({ error: "Invalid JSON body" }, 400);
    }

    const token = body.token;
    if (!validToken(token)) return reply({ error: "Invalid pairing token" }, 400);
    const action = body.action === "prepare" || body.action === "status" ? body.action : "session";

    const admin = createClient(supabaseUrl, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const row = await findLinkByToken(admin, token);
    const rawLink = row.payload ?? {};

    if (action === "session") {
      const link = activeLink(row);
      const deviceId = String(link.deviceId ?? "");
      const { device, online } = await controllerOnline(admin, deviceId);
      const entranceId = String(link.entranceId ?? "");
      let entranceName = "Entrance";
      if (entranceId) {
        const { data: entrance } = await admin
          .from("app_records")
          .select("payload")
          .eq("collection_name", "entrances")
          .eq("record_id", entranceId)
          .maybeSingle();
        const name = (entrance?.payload as Record<string, unknown> | null)?.name;
        if (typeof name === "string" && name) entranceName = name.slice(0, 120);
      }
      return reply({
        success: true,
        status: "active",
        linkId: String(link.linkId ?? row.record_id),
        assignedName: String(link.assignedName ?? "Tenant").slice(0, 120),
        label: String(link.label ?? "").slice(0, 80),
        entranceName,
        deviceName: String(device.deviceName ?? "Door controller").slice(0, 120),
        controllerOnline: online,
        expiresAt: String(link.expiresAt ?? ""),
        commandId: typeof link.commandId === "string" ? link.commandId : null,
        commandExpiresAt: typeof link.commandExpiresAt === "string" ? link.commandExpiresAt : null,
        ...pairingDetails(link, deviceId),
      });
    }

    if (action === "prepare") {
      const link = activeLink(row);
      const deviceId = String(link.deviceId ?? "");
      const entranceId = String(link.entranceId ?? "");
      const linkId = String(link.linkId ?? row.record_id);
      const assignedUserId = typeof link.assignedUserId === "string" ? link.assignedUserId.trim() : "";
      if (assignedUserId && !(await assigneeActive(admin, assignedUserId))) {
        throw new PairingError(
          "The person assigned to this pairing link no longer has active access. Create a new link for an active user.",
          409,
          "assignee-inactive",
        );
      }
      const { online } = await controllerOnline(admin, deviceId);
      if (!online) {
        throw new PairingError(
          "The controller is offline. Ask the owner to check the door controller and try again.",
          409,
          "controller-offline",
        );
      }

      // Reuse the current command while its 90 second window is still open, so
      // refreshing the page does not restart the controller unnecessarily.
      const existingCommandId = typeof link.commandId === "string" ? link.commandId : "";
      if (existingCommandId) {
        const existing = await readCommand(admin, existingCommandId);
        const existingExpiry = Date.parse(String(existing?.expiresAt ?? ""));
        if (
          existing &&
          existing.deviceId === deviceId &&
          existing.status === "pending" &&
          Number.isFinite(existingExpiry) &&
          existingExpiry > Date.now() + 1_000
        ) {
          return reply({
            success: true,
            commandId: existingCommandId,
            expiresAt: pairingWindowDeadline(existing),
            delivered: typeof existing.deliveredAt === "string",
            ...pairingDetails(link, deviceId),
          });
        }
        if (existing && existing.status === "completed") {
          return reply({
            success: true,
            commandId: existingCommandId,
            expiresAt: pairingWindowDeadline(existing),
            completed: true,
            ...pairingDetails(link, deviceId),
          });
        }
      }

      // Cancel any older pending command for this link before opening a new
      // window, so the controller only receives the latest pairing command.
      const now = new Date();
      const { data: pendingRows } = await admin
        .from("app_records")
        .select("record_id,payload")
        .eq("collection_name", "enrollmentCommands")
        .filter("payload->>deviceId", "eq", deviceId)
        .filter("payload->>status", "eq", "pending")
        .limit(20);
      for (const pendingRow of pendingRows ?? []) {
        const pending = (pendingRow.payload ?? {}) as Record<string, unknown>;
        if (pending.linkId !== linkId || pending.commandType !== "enroll-proximity") continue;
        await admin
          .from("app_records")
          .update({
            payload: {
              ...pending,
              status: "cancelled",
              result: "cancelled",
              errorCode: "cancelled-by-link",
            },
            updated_at: now.toISOString(),
          })
          .eq("collection_name", "enrollmentCommands")
          .eq("record_id", pendingRow.record_id)
          .filter("payload->>status", "eq", "pending");
      }

      const commandId = `cmd_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
      // 90 s pairing window plus 30 s to capture the bond/IRK and retry the
      // acknowledgement after the phone link closes.
      const expiresAt = new Date(now.getTime() + PROXIMITY_COMMAND_TTL_MS).toISOString();
      const pairingWindowExpiresAt = new Date(now.getTime() + PAIRING_WINDOW_MS).toISOString();
      const command = {
        commandId,
        deviceId,
        entranceId,
        requestedBy: row.owner_uid ?? "pairing-link",
        requestedByName: String(link.assignedName ?? "Pairing link").slice(0, 120),
        commandType: "enroll-proximity",
        kind: "proximity",
        label: String(link.label ?? link.assignedName ?? "Bluetooth Phone").slice(0, 80),
        action: "enroll",
        requestedAt: now.toISOString(),
        expiresAt,
        pairingWindowMs: PAIRING_WINDOW_MS,
        pairingWindowExpiresAt,
        status: "pending",
        deliveredAt: null,
        deliveryNonce: null,
        acknowledgedAt: null,
        result: null,
        errorCode: null,
        uid: null,
        bleAddress: null,
        sensorTemplateId: null,
        isDemo: false,
        pairingCode: String(link.pairingCode ?? ""),
        linkId: String(link.linkId ?? row.record_id),
        assignedUserId: typeof link.assignedUserId === "string" ? link.assignedUserId : null,
        assignedName: String(link.assignedName ?? "Tenant"),
        role: String(link.role ?? "tenant"),
      };

      const insert = await admin.from("app_records").insert({
        collection_name: "enrollmentCommands",
        record_id: commandId,
        owner_uid: row.owner_uid,
        entrance_id: entranceId || null,
        payload: command,
        updated_at: now.toISOString(),
      });
      if (insert.error) {
        console.error("Pairing command insert failed:", insert.error);
        throw new PairingError("Could not start pairing on the controller.", 500, "command-failed");
      }

      const nextLink = {
        ...link,
        commandId,
        commandExpiresAt: expiresAt,
        preparedAt: now.toISOString(),
      };
      const linkUpdate = await admin
        .from("app_records")
        .update({ payload: nextLink, updated_at: now.toISOString() })
        .eq("collection_name", "proximityEnrollLinks")
        .eq("record_id", row.record_id);
      if (linkUpdate.error) {
        console.error("Pairing link update failed:", linkUpdate.error);
      }

      // Give the controller a brief moment to pick the command up on its
      // 250 ms heartbeat, so it is already advertising when the user taps
      // Connect and the browser chooser can see it.
      let delivered = false;
      let latestCommand: Record<string, unknown> | null = command;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const fresh = await readCommand(admin, commandId);
        if (fresh) latestCommand = fresh;
        if (fresh && typeof fresh.deliveredAt === "string") {
          delivered = true;
          break;
        }
        if (fresh && fresh.status !== "pending") break;
      }

      return reply({
        success: true,
        commandId,
        expiresAt: pairingWindowDeadline(latestCommand),
        delivered,
        ...pairingDetails(link, deviceId),
      });
    }

    if (rawLink.status === "consumed") {
      return reply({
        success: true,
        status: "paired",
        consumed: true,
        bleAddress: String(rawLink.bleAddress ?? ""),
        proximityId: String(rawLink.proximityId ?? ""),
        assignedName: String(rawLink.assignedName ?? ""),
      });
    }

    const link = activeLink(row);
    const commandId = typeof body.commandId === "string" && validId(body.commandId)
      ? body.commandId
      : (typeof link.commandId === "string" ? link.commandId : "");
    const command = commandId ? await readCommand(admin, commandId) : null;

    if (command?.status === "completed") {
      const credential = await finalizeLink(admin, row, link, command);
      if (credential) {
        return reply({
          success: true,
          status: "paired",
          consumed: true,
          commandId,
          credential,
          bleAddress: credential.bleAddress,
          proximityId: credential.proximityId,
          assignedName: credential.assignedName,
        });
      }
    }

    if (command?.status === "failed" || command?.status === "expired" || command?.status === "cancelled") {
      return reply({
        success: true,
        status: "failed",
        commandId,
        commandStatus: command.status,
        errorCode: typeof command.errorCode === "string" ? command.errorCode : null,
      });
    }

    return reply({
      success: true,
      status: "waiting",
      commandId,
      commandStatus: command?.status ?? "none",
      delivered: typeof command?.deliveredAt === "string",
    });
  } catch (error) {
    if (error instanceof PairingError) {
      return reply({ error: error.message, code: error.code }, error.status);
    }
    console.error("Proximity pairing error:", error);
    return reply({ error: "The pairing service is temporarily unavailable." }, 500);
  }
});
