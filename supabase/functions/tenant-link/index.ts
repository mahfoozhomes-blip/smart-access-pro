import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function getKey(variable: string, legacyVariable: string): string {
  const raw = Deno.env.get(variable);
  if (raw) {
    try {
      const keys = JSON.parse(raw);
      if (typeof keys.default === "string") return keys.default;
    } catch {
      console.error(`Invalid ${variable} environment variable.`);
    }
  }
  return Deno.env.get(legacyVariable) ?? "";
}

class LinkError extends Error {
  constructor(message: string, readonly status = 400, readonly code = "invalid-link") {
    super(message);
  }
}

type Row = { record_id: string; owner_uid: string | null; payload: Record<string, unknown> | null };

type LinkContext = {
  invitation: Record<string, unknown>;
  invitationRow: Row;
  tenantName: string;
  entranceId: string;
  entranceName: string;
  deviceId: string;
  device: Record<string, unknown>;
  ownerUid: string;
  canUnlock: boolean;
  reason: string | null;
  /** Set when a person-level permission check blocked the link. */
  code: string | null;
};

const validToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{8,120}$/.test(value);

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{3,80}$/.test(value);

type Denial = { message: string; code: string; status: number };

/**
 * Shared links must obey the same per-account Remote switch as the app. This is
 * re-read from the database on every call (never cached), so revoking Remote for
 * the account behind a link takes effect on the next attempt, and re-enabling it
 * works again without the visitor reloading the page.
 */
async function profileRemoteDenial(
  admin: ReturnType<typeof createClient>,
  userId: string,
): Promise<Denial | null> {
  const { data: profile } = await admin
    .from("profiles")
    .select("id,status,extra_permissions,remote_unlock_enabled")
    .eq("id", userId)
    .maybeSingle();
  if (!profile) {
    return { message: "The user for this link no longer exists.", code: "user-missing", status: 410 };
  }
  if (profile.status !== "active") {
    return { message: "This account is not active, so this link cannot unlock the door.", code: "user-inactive", status: 403 };
  }
  const extra = Array.isArray(profile.extra_permissions)
    ? (profile.extra_permissions as unknown[]).map(String)
    : [];
  if (profile.remote_unlock_enabled !== true && !extra.includes("device.remoteUnlock")) {
    return {
      message: "Remote access is revoked for this user. The owner must enable Remote again.",
      code: "remote-disabled",
      status: 403,
    };
  }
  return null;
}

const activeTenant = (tenant: Record<string, unknown> | null): boolean => {
  if (!tenant) return true;
  if (tenant.status !== "active") return false;
  // A tenancy scheduled to start later must not unlock the door early.
  const from = Date.parse(String(tenant.validFrom ?? ""));
  if (Number.isFinite(from) && from > Date.now() + 60_000) return false;
  if (tenant.noExpiry === true) return true;
  const until = Date.parse(String(tenant.validUntil ?? ""));
  return !Number.isFinite(until) || until > Date.now();
};

type InvitationContext = {
  invitation: Record<string, unknown>;
  invitationRow: Row;
  invitationId: string;
};

/**
 * Validates the key itself: it must exist, still be active, unused and inside
 * its window. Shared by every action so a revoked or expired key is rejected
 * before any permission or controller work.
 */
async function resolveInvitation(
  admin: ReturnType<typeof createClient>,
  token: string,
): Promise<InvitationContext> {
  const { data: invitations, error: invitationError } = await admin
    .from("app_records")
    .select("record_id,owner_uid,payload")
    .eq("collection_name", "invitations")
    .filter("payload->>token", "eq", token)
    .limit(1);
  if (invitationError) throw new LinkError("Could not verify this link.", 500, "lookup-failed");
  const invitationRow = (invitations?.[0] ?? null) as Row | null;
  if (!invitationRow?.payload) throw new LinkError("This invitation link was not found.", 404, "not-found");

  const invitation = invitationRow.payload;
  if (invitation.status !== "active") {
    throw new LinkError("This invitation is no longer active.", 410, "inactive");
  }
  // A Remote revocation suspends the links it owns with this flag while the
  // audit row is kept. Reject it even if an older writer left status active.
  if (invitation.suspendedForAccess === true) {
    throw new LinkError(
      "This invitation is suspended because access was revoked.",
      403,
      "suspended",
    );
  }
  if (Number(invitation.uses ?? 0) >= Number(invitation.maxUses ?? 1)) {
    throw new LinkError("This invitation has reached its usage limit.", 410, "used");
  }
  if (invitation.noExpiry !== true) {
    const expiry = Date.parse(String(invitation.validUntil ?? ""));
    if (!Number.isFinite(expiry) || expiry <= Date.now()) {
      throw new LinkError("This invitation has expired.", 410, "expired");
    }
  }
  if (invitation.permissionLevel !== "remote-unlock") {
    throw new LinkError("This link is view-only and cannot operate the door.", 403, "view-only");
  }

  return {
    invitation,
    invitationRow,
    invitationId: String(invitation.invitationId ?? invitationRow.record_id),
  };
}

async function resolveContext(
  admin: ReturnType<typeof createClient>,
  token: string,
  /** The session read reports a revoked user instead of failing the page. */
  deferPermissionDenial = false,
  invitationContext?: InvitationContext,
): Promise<LinkContext> {
  // Held in an object so the type stays visible after the closure assigns it.
  const state: { denial: Denial | null } = { denial: null };
  const deny = (next: Denial): void => {
    if (deferPermissionDenial) state.denial = next;
    else throw new LinkError(next.message, next.status, next.code);
  };
  const { invitation, invitationRow } = invitationContext ?? (await resolveInvitation(admin, token));

  // The tenancy and the account bound to the link are independent reads, and
  // the account check is the one that must be strict. Run them together so the
  // tap-to-command path spends one round trip here instead of two.
  const tenantId = typeof invitation.tenantId === "string" ? invitation.tenantId : "";
  const recipientUserId =
    typeof invitation.recipientUserId === "string" ? invitation.recipientUserId : "";
  const tenantPromise = tenantId
    ? admin
      .from("app_records")
      .select("record_id,owner_uid,payload")
      .eq("collection_name", "tenants")
      .eq("record_id", tenantId)
      .maybeSingle()
    : Promise.resolve({ data: null } as { data: { payload?: unknown } | null });
  const recipientPromise = recipientUserId
    ? profileRemoteDenial(admin, recipientUserId)
    : Promise.resolve(null);

  const [tenantResult, recipientDenial] = await Promise.all([tenantPromise, recipientPromise]);
  const tenant = ((tenantResult?.data?.payload ?? null) as Record<string, unknown> | null);

  if (tenantId) {
    if (!tenant) throw new LinkError("The tenant for this link no longer exists.", 410, "tenant-missing");
    if (!activeTenant(tenant)) throw new LinkError("This tenancy is no longer active.", 410, "tenant-inactive");
    // The owner's remote-unlock switch on the tenancy is authoritative, even
    // while an older link is still valid.
    const permissions = (tenant.permissions ?? {}) as Record<string, unknown>;
    if (permissions.remoteUnlock !== true) {
      deny({
        message: "Remote access is revoked for this user. The owner must enable Remote again.",
        code: "remote-disabled",
        status: 403,
      });
    }
  }

  // A link can be bound to an account even when it also names a tenancy; the
  // account switch is enforced in both cases and is never cached.
  if (recipientDenial) deny(recipientDenial);

  const tenantName = String(
    tenant?.fullName ?? invitation.tenantName ?? "Tenant",
  ).slice(0, 120);
  const entranceId = String(invitation.entranceId || tenant?.entranceId || "");
  if (!entranceId) {
    throw new LinkError("This link has no entrance assigned.", 409, "no-entrance");
  }

  // Revoking Remote for the account behind a tenancy must also block a link
  // created for the tenancy. The profiles are re-read on every request, so a
  // revoked user is blocked even after the visitor reloads the page. A link
  // bound to an account was already checked above, so re-reading the tenancy's
  // profiles is skipped in that case to save a round trip.
  const linkedProfilesPromise = tenantId && !recipientUserId
    ? admin
      .from("profiles")
      .select("id,status,extra_permissions,remote_unlock_enabled")
      .eq("tenant_id", tenantId)
    : Promise.resolve({ data: null } as { data: unknown[] | null });

  const entrancePromise = admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "entrances")
    .eq("record_id", entranceId)
    .maybeSingle();

  const directDevicesPromise = admin
    .from("app_records")
    .select("record_id,owner_uid,payload")
    .eq("collection_name", "devices")
    .eq("entrance_id", entranceId)
    .limit(10);

  const [linkedProfilesResult, entranceResult, directDevices] = await Promise.all([
    linkedProfilesPromise,
    entrancePromise,
    directDevicesPromise,
  ]);

  const linkedProfiles = linkedProfilesResult?.data as
    | Array<{
      status?: unknown;
      extra_permissions?: unknown;
      remote_unlock_enabled?: unknown;
    }>
    | null;
  if (tenantId && linkedProfiles && linkedProfiles.length > 0) {
    const allowed = linkedProfiles.filter((profile) => {
      const extra = Array.isArray(profile.extra_permissions)
        ? (profile.extra_permissions as unknown[]).map(String)
        : [];
      return profile.status === "active" &&
        (profile.remote_unlock_enabled === true || extra.includes("device.remoteUnlock"));
    });
    // A tenancy with one linked account is that person's key: the account
    // switch alone decides. With several accounts the tenancy switch decides,
    // but at least one linked account must still be active with Remote on.
    if (allowed.length === 0) {
      deny({
        message: "Remote access is revoked for this user. The owner must enable Remote again.",
        code: "remote-disabled",
        status: 403,
      });
    }
  }

  const entranceName = String(
    (entranceResult?.data?.payload as Record<string, unknown> | null)?.name ?? "Entrance",
  ).slice(0, 120);

  if (state.denial) {
    // The link itself is valid. Only the person's Remote permission is revoked,
    // so the page can explain that and recover as soon as it is re-enabled.
    return {
      invitation,
      invitationRow,
      tenantName,
      entranceId,
      entranceName,
      deviceId: "",
      device: {},
      ownerUid: invitationRow.owner_uid ?? "",
      canUnlock: false,
      reason: state.denial.message,
      code: state.denial.code,
    };
  }

  let devices = directDevices?.data;
  if (!devices || devices.length === 0) {
    const fallback = await admin
      .from("app_records")
      .select("record_id,owner_uid,payload")
      .eq("collection_name", "devices")
      .filter("payload->>entranceId", "eq", entranceId)
      .limit(10);
    devices = fallback.data;
  }
  const deviceRows = (devices ?? []) as Row[];
  const chosen =
    deviceRows.find((row) => {
      const capabilities = (row.payload?.capabilities ?? {}) as Record<string, unknown>;
      return capabilities.remoteUnlock === true;
    }) ?? deviceRows[0];
  if (!chosen?.payload) {
    throw new LinkError("No controller is configured for this entrance.", 404, "no-controller");
  }

  const device = chosen.payload;
  const capabilities = (device.capabilities ?? {}) as Record<string, unknown>;
  const lastSeen = Date.parse(String(device.lastSeen ?? ""));
  const age = Date.now() - lastSeen;
  const online =
    device.status === "online" &&
    Number.isFinite(lastSeen) &&
    age >= -15_000 &&
    age <= 90_000;
  let reason: string | null = null;
  if (capabilities.remoteUnlock !== true) reason = "This controller does not support remote unlock.";
  else if (!online) reason = "The controller is offline. Ask the owner to check the entrance controller.";

  return {
    invitation,
    invitationRow,
    tenantName,
    entranceId,
    entranceName,
    deviceId: String(device.deviceId ?? chosen.record_id),
    device,
    ownerUid: chosen.owner_uid ?? invitationRow.owner_uid ?? "",
    canUnlock: reason === null,
    reason,
    code: null,
  };
}

async function updateLinkedEvent(
  admin: ReturnType<typeof createClient>,
  command: Record<string, unknown>,
): Promise<void> {
  const eventId = typeof command.eventId === "string" ? command.eventId : "";
  if (!eventId) return;
  const { data: eventRow } = await admin
    .from("app_records")
    .select("payload")
    .eq("collection_name", "accessEvents")
    .eq("record_id", eventId)
    .maybeSingle();
  const event = (eventRow?.payload ?? null) as Record<string, unknown> | null;
  if (!event || event.result !== "info") return;

  const acknowledged = command.status === "acknowledged";
  const relayMs = Number(command.relayMs ?? 0);
  const { error } = await admin
    .from("app_records")
    .update({
      payload: {
        ...event,
        result: acknowledged ? "granted" : "denied",
        note: acknowledged
          ? `Tenant link unlock acknowledged by controller${Number.isFinite(relayMs) && relayMs > 0 ? ` (${relayMs} ms timed release)` : ""}`
          : `Tenant link unlock ${String(command.status ?? "failed")}${command.errorCode ? ` (${String(command.errorCode)})` : ""}`,
      },
      updated_at: new Date().toISOString(),
    })
    .eq("collection_name", "accessEvents")
    .eq("record_id", eventId);
  if (error) console.error("Tenant link event update failed:", error);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ error: "POST required" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const secretKey = getKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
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
    if (!validToken(token)) return reply({ error: "Invalid invitation token" }, 400);
    const action = body.action === "unlock" || body.action === "status" ? body.action : "session";

    const admin = createClient(supabaseUrl, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    // The status poll is on the phone's hot path: it runs every few hundred
    // milliseconds while an unlock is pending. It only needs the key record, not
    // the tenancy, profile, entrance and controller resolution, so it skips the
    // heavier lookups and confirms the acknowledgement sooner.
    if (action === "status") {
      const commandId = body.commandId;
      if (!validId(commandId)) return reply({ error: "Invalid command ID" }, 400);
      const [invitationContext, commandResult] = await Promise.all([
        resolveInvitation(admin, token),
        admin
          .from("app_records")
          .select("payload")
          .eq("collection_name", "unlockCommands")
          .eq("record_id", commandId)
          .maybeSingle(),
      ]);
      const { invitationId } = invitationContext;
      const { data: commandRow } = commandResult;
      const command = (commandRow?.payload ?? null) as Record<string, unknown> | null;
      if (!command || command.linkInvitationId !== invitationId) {
        return reply({ error: "Unlock command not found" }, 404);
      }
      if (command.status !== "pending") void updateLinkedEvent(admin, command);
      return reply({
        success: true,
        commandId,
        status: command.status,
        acknowledged: command.status === "acknowledged",
        errorCode: command.errorCode ?? null,
      });
    }

    // The session read reports a revoked person instead of failing the page, so
    // the visitor sees why the door is blocked and the view can recover by
    // itself once the owner enables Remote again. Every unlock stays strict.
    const invitationContext = await resolveInvitation(admin, token);
    const invitationId = String(
      invitationContext.invitation.invitationId ?? invitationContext.invitationRow.record_id,
    );

    const context = await resolveContext(admin, token, action === "session", invitationContext);

    if (action === "session") {
      return reply({
        success: true,
        invitationId,
        tenantName: context.tenantName,
        entranceName: context.entranceName,
        canUnlock: context.canUnlock,
        reason: context.reason,
        revoked: context.code !== null && context.code !== "user-missing",
        code: context.code,
        permissionLevel: "remote-unlock",
      });
    }

    if (!context.canUnlock) {
      return reply({ error: context.reason ?? "Remote unlock is unavailable." }, 409);
    }

    const cutoff = new Date(Date.now() - 60_000).toISOString();
    const { data: recent } = await admin
      .from("app_records")
      .select("payload")
      .eq("collection_name", "unlockCommands")
      .eq("owner_uid", context.ownerUid)
      .filter("payload->>linkInvitationId", "eq", invitationId)
      .gte("updated_at", cutoff)
      .limit(10);
    if ((recent?.length ?? 0) >= 5) {
      return reply({ error: "Too many unlock requests. Wait a minute and try again." }, 429);
    }

    const now = new Date();
    const commandId = `cmd_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
    const eventId = `evt_${crypto.randomUUID().replaceAll("-", "").toLowerCase()}`;
    const expiresAt = new Date(now.getTime() + 20_000).toISOString();
    // Read the controller's current setting at request time, so an edited
    // release time governs every access method immediately.
    const durationValue = Number(context.device.unlockDurationMs ?? 3000);
    const unlockDurationMs = Number.isFinite(durationValue)
      ? Math.min(Math.max(Math.round(durationValue), 500), 10_000)
      : 3000;

    const command = {
      commandId,
      deviceId: context.deviceId,
      entranceId: context.entranceId,
      requestedBy: `link:${invitationId}`,
      requestedByName: context.tenantName,
      commandType: "remote-unlock",
      requestedAt: now.toISOString(),
      expiresAt,
      status: "pending",
      acknowledgedAt: null,
      result: null,
      errorCode: null,
      isDemo: false,
      unlockDurationMs,
      linkInvitationId: invitationId,
      eventId,
    };

    const event = {
      eventId,
      deviceId: context.deviceId,
      entranceId: context.entranceId,
      entranceName: context.entranceName,
      userId: typeof context.invitation.recipientUserId === "string"
        ? context.invitation.recipientUserId
        : null,
      tenantId: typeof context.invitation.tenantId === "string"
        ? context.invitation.tenantId
        : null,
      userName: context.tenantName,
      actorRole: "tenant",
      credentialType: "remote",
      credentialReference: commandId,
      eventType: "unlock-command",
      result: "info",
      timestamp: now.toISOString(),
      source: "remote",
      controllerId: context.deviceId,
      note: "Tenant link unlock requested; waiting for controller acknowledgement.",
      isDemo: false,
    };

    // Both rows are independent. Writing them together removes one serial round
    // trip from the tap-to-command path, which is latency the controller sees
    // before it can pick the command up.
    const [commandInsert, eventInsert] = await Promise.all([
      admin.from("app_records").insert({
        collection_name: "unlockCommands",
        record_id: commandId,
        owner_uid: context.ownerUid,
        entrance_id: context.entranceId,
        payload: command,
        updated_at: now.toISOString(),
      }),
      admin.from("app_records").insert({
        collection_name: "accessEvents",
        record_id: eventId,
        owner_uid: context.ownerUid,
        entrance_id: context.entranceId,
        payload: event,
        updated_at: now.toISOString(),
      }),
    ]);

    if (eventInsert.error) {
      console.error("Tenant link access event insert failed:", eventInsert.error);
      await admin
        .from("app_records")
        .delete()
        .eq("collection_name", "unlockCommands")
        .eq("record_id", commandId);
      return reply({ error: "Could not record the access log" }, 500);
    }

    if (commandInsert.error) {
      console.error("Tenant link command insert failed:", commandInsert.error);
      return reply({ error: "Could not queue the unlock request" }, 500);
    }

    return reply({
      success: true,
      commandId,
      status: "pending",
      expiresAt,
      message: "Unlock request sent to the controller.",
    });
  } catch (error) {
    if (error instanceof LinkError) return reply({ error: error.message, code: error.code }, error.status);
    console.error("Tenant link error:", error);
    return reply({ error: "The link service is temporarily unavailable." }, 500);
  }
});
