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
        body.action === "cancel"
      ? body.action
      : "enroll";
    const label = typeof body.label === "string" ? body.label.trim().slice(0, 80) : "";
    const uid = typeof body.uid === "string"
      ? body.uid.trim().toUpperCase().replace(/[^0-9A-F]/g, "").slice(0, 40)
      : "";
    const sensorTemplateId = Number(body.sensorTemplateId);

    // A cancel names an existing command instead of a device and a credential
    // kind, so the new-command checks below do not apply to it.
    if (action !== "cancel") {
      if (!validId(deviceId)) return reply({ error: "Invalid device ID" }, 400);
      if (kind !== "rfid" && kind !== "fingerprint") {
        return reply({ error: "Credential kind must be rfid or fingerprint" }, 400);
      }
      if (action === "enroll" && !label) {
        return reply({ error: "Enrollment label is required" }, 400);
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
    const capability = kind === "rfid" ? "rfidEnrollment" : "fingerprintEnrollment";

    if (capabilities[capability] !== true) {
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

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 120000);
    const commandId = `cmd_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;

    const commandType = action === "enroll"
      ? (kind === "rfid" ? "enroll-rfid" : "enroll-fingerprint")
      : action === "delete"
        ? (kind === "rfid" ? "delete-rfid" : "delete-fingerprint")
        : (kind === "rfid" ? "clear-rfid" : "clear-fingerprint");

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
