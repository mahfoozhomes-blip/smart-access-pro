import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", ...headers },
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

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{3,80}$/.test(value);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

function randomToken(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ error: "POST required" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const publishableKey = getKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
    const secretKey = getKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !publishableKey || !secretKey) {
      console.error("Supabase function environment is incomplete.");
      return reply({ error: "Server configuration error" }, 500);
    }

    const authorization = req.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return reply({ error: "Sign-in required" }, 401);
    }

    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: authData, error: authError } = await userClient.auth.getUser();
    if (authError || !authData.user) return reply({ error: "Invalid user session" }, 401);

    const authUser = authData.user;

    const admin = createClient(supabaseUrl, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return reply({ error: "Invalid JSON body" }, 400);
    }

    const deviceId = body.deviceId;
    const kind = body.kind;
    const action = body.action === "delete" || body.action === "clear" ||
        body.action === "cancel" ||
        body.action === "create-proximity-link" ||
        body.action === "proximity-link-status" ||
        body.action === "cancel-proximity-link"
      ? body.action
      : "enroll";
    const label = typeof body.label === "string" ? body.label.trim().slice(0, 80) : "";
    const uid = typeof body.uid === "string"
      ? body.uid.trim().toUpperCase().replace(/[^0-9A-F]/g, "").slice(0, 40)
      : "";
    const bleAddress = typeof body.bleAddress === "string"
      ? body.bleAddress.trim().toUpperCase().slice(0, 64)
      : "";
    const sensorTemplateId = Number(body.sensorTemplateId);
    const assignedUserId = typeof body.assignedUserId === "string"
      ? body.assignedUserId.trim().slice(0, 80)
      : "";
    const assignedName = typeof body.assignedName === "string"
      ? body.assignedName.trim().slice(0, 120)
      : "";
    const rawRole = typeof body.role === "string" ? body.role.trim().toLowerCase() : "";
    const requestedRole = ["owner", "parent", "tenant", "guest"].includes(rawRole)
      ? rawRole
      : "tenant";

    // A cancel names an existing command instead of a device and a credential
    // kind, so the new-command checks below do not apply to it. Link status and
    // cancellation name a link ID instead of a device.
    if (action !== "cancel" && action !== "proximity-link-status" && action !== "cancel-proximity-link") {
      if (!validId(deviceId)) return reply({ error: "Invalid device ID" }, 400);
      if (kind !== "rfid" && kind !== "fingerprint" && kind !== "proximity") {
        return reply({ error: "Credential kind must be rfid, fingerprint or proximity" }, 400);
      }
      if (
        action === "delete" &&
        kind === "proximity" &&
        !/^[A-Za-z0-9:_-]{4,64}$/.test(bleAddress)
      ) {
        return reply({ error: "A valid Bluetooth identifier is required" }, 400);
      }
      if ((action === "enroll" || action === "create-proximity-link") && !label) {
        return reply({ error: "Enrollment label is required" }, 400);
      }
      if (action === "create-proximity-link" && kind !== "proximity") {
        return reply({ error: "Pairing links are only available for Bluetooth proximity" }, 400);
      }
      if (action === "create-proximity-link" && !validId(assignedUserId)) {
        return reply({ error: "Select the user who owns this phone" }, 400);
      }
      if (action === "delete" && kind === "rfid" && !/^[0-9A-F]{4,40}$/.test(uid)) {
        return reply({ error: "A valid RFID UID is required" }, 400);
      }
      if (
        action === "delete" &&
        kind === "fingerprint" &&
        (!Number.isInteger(sensorTemplateId) || sensorTemplateId < 1 || sensorTemplateId > 127)
      ) {
        return reply({ error: "A valid fingerprint sensor ID is required" }, 400);
      }
    }

    const { data: profile, error: profileError } = await admin
      .from("profiles")
      .select("id,display_name,full_name,role,status,tenant_id,entrance_ids,extra_permissions")
      .eq("id", authUser.id)
      .maybeSingle();

    if (profileError) {
      console.error("Profile lookup failed:", profileError);
      return reply({ error: "Profile lookup failed" }, 500);
    }

    if (!profile || profile.status !== "active") {
      return reply({ error: "Account is not active" }, 403);
    }

    // A person whose configured period has ended cannot add or remove
    // credentials either, so an expired tenancy cannot be re-armed without the
    // owner extending its access first.
    const tenantId = typeof profile.tenant_id === "string" ? profile.tenant_id : "";
    if (tenantId) {
      const { data: tenantRecord, error: tenantError } = await admin
        .from("app_records")
        .select("payload")
        .eq("collection_name", "tenants")
        .eq("record_id", tenantId)
        .maybeSingle();

      if (tenantError) {
        console.error("Tenant lookup failed:", tenantError);
        return reply({ error: "Could not verify the access period" }, 500);
      }

      const tenant = (tenantRecord?.payload ?? null) as Record<string, unknown> | null;
      if (!tenant) return reply({ error: "The access period could not be verified" }, 403);
      if (tenant.status !== "active") {
        return reply({ error: "Access has been revoked" }, 403);
      }
      const validFrom = Date.parse(String(tenant.validFrom ?? ""));
      if (Number.isFinite(validFrom) && validFrom > Date.now() + 60_000) {
        return reply({ error: "The access period has not started yet" }, 403);
      }
      if (tenant.noExpiry !== true) {
        const validUntil = Date.parse(String(tenant.validUntil ?? ""));
        if (Number.isFinite(validUntil) && validUntil <= Date.now()) {
          return reply({ error: "The access period has ended. Extend it in Users first." }, 403);
        }
      }
    }

    const role = String(profile.role ?? "");
    const extras = Array.isArray(profile.extra_permissions) ? profile.extra_permissions : [];

    if (role !== "owner" && !extras.includes("credentials.manage")) {
      return reply({ error: "Credential management permission denied" }, 403);
    }

    // One-time pairing link management. The link is opened by a tenant without
    // a portal login, so the link page calls the public proximity-pairing
    // function instead of this authenticated endpoint.
    if (action === "proximity-link-status" || action === "cancel-proximity-link") {
      const linkId = typeof body.linkId === "string" ? body.linkId.trim() : "";
      if (!/^plink_[A-Za-z0-9_]{8,70}$/.test(linkId) && !validId(linkId)) {
        return reply({ error: "A valid pairing link ID is required" }, 400);
      }
      const { data: linkRow, error: linkError } = await admin
        .from("app_records")
        .select("payload,owner_uid")
        .eq("collection_name", "proximityEnrollLinks")
        .eq("record_id", linkId)
        .maybeSingle();
      if (linkError) {
        console.error("Pairing link lookup failed:", linkError);
        return reply({ error: "Could not read the pairing link" }, 500);
      }
      if (!linkRow) return reply({ error: "Pairing link not found" }, 404);
      const linkPayload = (linkRow.payload ?? {}) as Record<string, unknown>;
      if (linkRow.owner_uid !== authUser.id && role !== "owner") {
        return reply({ error: "You cannot manage this pairing link" }, 403);
      }

      if (action === "cancel-proximity-link") {
        if (linkPayload.status === "active") {
          const cancelledAt = new Date().toISOString();
          await admin
            .from("app_records")
            .update({
              payload: { ...linkPayload, status: "cancelled", cancelledAt },
              updated_at: cancelledAt,
            })
            .eq("collection_name", "proximityEnrollLinks")
            .eq("record_id", linkId);
          const commandId = typeof linkPayload.commandId === "string" ? linkPayload.commandId : "";
          if (commandId) {
            const { data: commandRow } = await admin
              .from("app_records")
              .select("payload")
              .eq("collection_name", "enrollmentCommands")
              .eq("record_id", commandId)
              .maybeSingle();
            const command = (commandRow?.payload ?? null) as Record<string, unknown> | null;
            if (command && command.status === "pending") {
              await admin
                .from("app_records")
                .update({
                  payload: {
                    ...command,
                    status: "cancelled",
                    result: "cancelled",
                    errorCode: "cancelled-by-owner",
                  },
                  updated_at: cancelledAt,
                })
                .eq("collection_name", "enrollmentCommands")
                .eq("record_id", commandId)
                .filter("payload->>status", "eq", "pending");
            }
          }
        }
        return reply({ success: true, linkId, status: "cancelled" });
      }

      let linkStatus = String(linkPayload.status ?? "");
      const linkExpiry = Date.parse(String(linkPayload.expiresAt ?? ""));
      if (linkStatus === "active" && (!Number.isFinite(linkExpiry) || linkExpiry <= Date.now())) {
        linkStatus = "expired";
      }
      let commandStatus: string | null = null;
      const linkCommandId = typeof linkPayload.commandId === "string" ? linkPayload.commandId : "";
      if (linkCommandId) {
        const { data: commandRow } = await admin
          .from("app_records")
          .select("payload")
          .eq("collection_name", "enrollmentCommands")
          .eq("record_id", linkCommandId)
          .maybeSingle();
        const command = (commandRow?.payload ?? null) as Record<string, unknown> | null;
        if (command) commandStatus = String(command.status ?? "");
      }
      return reply({
        success: true,
        link: {
          linkId,
          status: linkStatus,
          commandStatus,
          consumed: linkStatus === "consumed",
          expiresAt: String(linkPayload.expiresAt ?? ""),
          assignedName: String(linkPayload.assignedName ?? ""),
          label: String(linkPayload.label ?? ""),
          bleAddress: typeof linkPayload.bleAddress === "string" ? linkPayload.bleAddress : null,
          proximityId: typeof linkPayload.proximityId === "string" ? linkPayload.proximityId : null,
          consumedAt: typeof linkPayload.consumedAt === "string" ? linkPayload.consumedAt : null,
        },
      });
    }

    // Closing the enrollment dialog must not leave the controller waiting for a
    // card or a finger. The command is marked cancelled here, and the device
    // learns that on its next keepalive beat, so it leaves enrollment mode at
    // once instead of waiting for its own 90 second fallback timeout. The
    // browser can still disappear without cancelling; the timeout stays then.
    if (action === "cancel") {
      const cancelId = typeof body.commandId === "string" ? body.commandId.trim() : "";
      if (!/^cmd_[A-Za-z0-9_]{8,80}$/.test(cancelId)) {
        return reply({ error: "A valid enrollment command ID is required" }, 400);
      }

      const { data: commandRow, error: commandError } = await admin
        .from("app_records")
        .select("payload,owner_uid")
        .eq("collection_name", "enrollmentCommands")
        .eq("record_id", cancelId)
        .maybeSingle();

      if (commandError) {
        console.error("Enrollment cancel lookup failed:", commandError);
        return reply({ error: "Could not cancel the enrollment" }, 500);
      }
      if (!commandRow) return reply({ success: true, commandId: cancelId, status: "missing" });

      const cancelPayload = (commandRow.payload ?? {}) as Record<string, unknown>;
      const commandAction = String(cancelPayload.action ?? "enroll");
      if (commandAction !== "enroll") {
        return reply({ error: "Only an enrollment can be cancelled" }, 409);
      }

      const ownsCommand = commandRow.owner_uid === authUser.id ||
        cancelPayload.requestedBy === authUser.id ||
        role === "owner";
      if (!ownsCommand) return reply({ error: "You cannot cancel this enrollment" }, 403);

      if (cancelPayload.status !== "pending") {
        return reply({
          success: true,
          commandId: cancelId,
          status: String(cancelPayload.status ?? ""),
        });
      }

      const cancelledAt = new Date().toISOString();
      const { error: cancelError } = await admin
        .from("app_records")
        .update({
          payload: {
            ...cancelPayload,
            status: "cancelled",
            result: "cancelled",
            errorCode: "cancelled-by-user",
            cancelledAt,
          },
          updated_at: cancelledAt,
        })
        .eq("collection_name", "enrollmentCommands")
        .eq("record_id", cancelId)
        .filter("payload->>status", "eq", "pending");

      if (cancelError) {
        console.error("Enrollment cancel update failed:", cancelError);
        return reply({ error: "Could not cancel the enrollment" }, 500);
      }

      return reply({ success: true, commandId: cancelId, status: "cancelled" });
    }

    const { data: deviceRecord, error: deviceError } = await admin
      .from("app_records")
      .select("payload")
      .eq("collection_name", "devices")
      .eq("record_id", deviceId)
      .maybeSingle();

    if (deviceError) {
      console.error("Device lookup failed:", deviceError);
      return reply({ error: "Device lookup failed" }, 500);
    }

    if (!deviceRecord) return reply({ error: "Controller not found" }, 404);

    const device = (deviceRecord.payload ?? {}) as Record<string, unknown>;
    const entranceId = device.entranceId;

    if (typeof entranceId !== "string" || !entranceId) {
      return reply({ error: "Controller entrance is not configured" }, 409);
    }

    const assignedEntrances = Array.isArray(profile.entrance_ids) ? profile.entrance_ids : [];
    const entranceAllowed =
      role === "owner" ||
      assignedEntrances.includes("*") ||
      assignedEntrances.includes(entranceId);

    if (!entranceAllowed) return reply({ error: "You cannot access this entrance" }, 403);

    const lastSeen = Date.parse(String(device.lastSeen ?? ""));
    const ageMs = Date.now() - lastSeen;

    // Enrollment needs the controller now: it waits for a card or a finger and
    // expires in 90 seconds. A delete or a clear is durable instead. The command
    // row is stored and the controller runs it on the first heartbeat that sees
    // it, so an offline controller must not block removing the credential from
    // the website. The deletion marker keeps it blocked until the hardware copy
    // is gone.
    if (
      action === "enroll" &&
      (device.status !== "online" ||
        !Number.isFinite(lastSeen) ||
        ageMs < -15000 ||
        ageMs > 90000)
    ) {
      return reply({ error: "Controller is offline or heartbeat is stale" }, 409);
    }

    const capabilities = (device.capabilities ?? {}) as Record<string, unknown>;
    const capability = kind === "rfid"
      ? "rfidEnrollment"
      : kind === "fingerprint"
        ? "fingerprintEnrollment"
        : "proximityEnrollment";

    // Proximity is part of the current firmware; an older device record may
    // not list the capability yet. Only an explicit false disables it.
    const capabilityOk = kind === "proximity"
      ? capabilities[capability] !== false
      : capabilities[capability] === true;
    if (!capabilityOk) {
      return reply({ error: `Controller does not report ${kind} enrollment capability` }, 409);
    }

    const cutoff = Date.now() - 60000;

    const { data: recent, error: rateError } = await admin
      .from("app_records")
      .select("payload")
      .eq("collection_name", "enrollmentCommands")
      .eq("owner_uid", authUser.id)
      // Only the last minute can affect the limit. Reading arbitrary older rows
      // made the count depend on table order, so a burst of deletes could be
      // rejected while the recent window was actually clear.
      .gte("updated_at", new Date(cutoff).toISOString())
      .order("updated_at", { ascending: false })
      .limit(200);

    if (rateError) {
      console.error("Enrollment rate-limit check failed:", rateError);
      return reply({ error: "Could not verify enrollment request limit" }, 500);
    }

    // Enrolment occupies the sensor and stays tightly limited. Deleting or
    // clearing credentials is administrative: the dashboard queues those
    // requests, so the same three-per-minute cap made removing several
    // fingerprints impossible (the fourth delete always hit a 429). Count each
    // action separately so a delete never consumes an enrolment slot. The
    // dashboard sends at most one delete every 1.2 s (about 50 a minute), so the
    // administrative ceiling sits above that at 60 a minute.
    const limitPerMinute = action === "enroll" ? 3 : 60;
    const recentCount = (recent ?? []).filter((row) => {
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const requestedAt = Date.parse(String(payload.requestedAt ?? ""));
      const commandAction = payload.action === "delete" || payload.action === "clear"
        ? payload.action
        : "enroll";
      return (
        payload.requestedBy === authUser.id &&
        commandAction === action &&
        Number.isFinite(requestedAt) &&
        requestedAt > cutoff
      );
    }).length;

    if (recentCount >= limitPerMinute) {
      return reply(
        {
          error: action === "enroll"
            ? "Credential request limit reached. Try again in one minute."
            : "The controller is still applying recent credential changes. Try again in a few seconds.",
          retryAfterSeconds: 60,
        },
        429,
        { "Retry-After": "60" },
      );
    }

    if (action === "create-proximity-link") {
      const linkNow = new Date();
      const { count: recentLinks, error: linkCountError } = await admin
        .from("app_records")
        .select("record_id", { count: "exact", head: true })
        .eq("collection_name", "proximityEnrollLinks")
        .eq("owner_uid", authUser.id)
        .gte("updated_at", new Date(cutoff).toISOString());
      if (linkCountError) {
        console.error("Pairing link rate-limit check failed:", linkCountError);
        return reply({ error: "Could not verify the pairing link limit" }, 500);
      }
      if ((recentLinks ?? 0) >= 10) {
        return reply({ error: "Too many pairing links. Wait a minute and try again." }, 429);
      }

      const token = randomToken(crypto.getRandomValues(new Uint8Array(32)));
      const tokenHash = await sha256(token);
      const pairingCode = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      const linkId = `plink_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
      const expiresAt = new Date(linkNow.getTime() + 15 * 60_000);
      const linkPayload = {
        linkId,
        tokenHash,
        deviceId,
        entranceId,
        ownerUid: authUser.id,
        ownerName: profile.display_name || profile.full_name || authUser.email || "User",
        assignedUserId,
        assignedName: assignedName || label,
        role: requestedRole,
        label,
        pairingCode,
        status: "active",
        createdAt: linkNow.toISOString(),
        expiresAt: expiresAt.toISOString(),
        commandId: null,
        commandExpiresAt: null,
        consumedAt: null,
        bleAddress: null,
        proximityId: null,
        isDemo: false,
      };
      const { error: linkInsertError } = await admin.from("app_records").insert({
        collection_name: "proximityEnrollLinks",
        record_id: linkId,
        owner_uid: authUser.id,
        entrance_id: entranceId,
        payload: linkPayload,
        updated_at: linkNow.toISOString(),
      });
      if (linkInsertError) {
        console.error("Pairing link insert failed:", linkInsertError);
        return reply({ error: "Could not create the pairing link" }, 500);
      }
      return reply({
        success: true,
        linkId,
        token,
        deviceId,
        kind: "proximity",
        expiresAt: expiresAt.toISOString(),
      });
    }

    const now = new Date();
    // Pairing mode on the controller lasts 60 seconds; keep the command valid
    // just long enough to receive the acknowledgement.
    const ttlMs = kind === "proximity" && action === "enroll" ? 65000 : 120000;
    const expiresAt = new Date(now.getTime() + ttlMs);
    const commandId = `cmd_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;

    const commandType = action === "enroll"
      ? (kind === "rfid" ? "enroll-rfid" : kind === "fingerprint" ? "enroll-fingerprint" : "enroll-proximity")
      : action === "delete"
        ? (kind === "rfid" ? "delete-rfid" : kind === "fingerprint" ? "delete-fingerprint" : "delete-proximity")
        : (kind === "rfid" ? "clear-rfid" : kind === "fingerprint" ? "clear-fingerprint" : "clear-proximity");

    const command = {
      commandId,
      deviceId,
      entranceId,
      requestedBy: authUser.id,
      requestedByName: profile.display_name || profile.full_name || authUser.email || "User",
      commandType,
      kind,
      label: action === "enroll" ? label : null,
      action,
      requestedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      status: "pending",
      deliveredAt: null,
      deliveryNonce: null,
      acknowledgedAt: null,
      result: null,
      errorCode: null,
      uid: action === "delete" && kind === "rfid" ? uid : null,
      bleAddress: action === "delete" && kind === "proximity" ? bleAddress : null,
      sensorTemplateId: action === "delete" && kind === "fingerprint" ? sensorTemplateId : null,
      isDemo: false,
    };

    const { error: insertError } = await admin.from("app_records").insert({
      collection_name: "enrollmentCommands",
      record_id: commandId,
      owner_uid: authUser.id,
      entrance_id: entranceId,
      payload: command,
      updated_at: now.toISOString(),
    });

    if (insertError) {
      console.error("Enrollment command insert failed:", insertError);
      return reply({ error: "Could not create enrollment command" }, 500);
    }

    return reply({
      success: true,
      commandId,
      deviceId,
      kind,
      action,
      expiresAt: expiresAt.toISOString(),
      status: "pending",
    });
  } catch (error) {
    console.error("Request enrollment error:", error);
    return reply({ error: "Internal server error" }, 500);
  }
});
