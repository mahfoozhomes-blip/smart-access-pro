import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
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

/**
 * Reads the `sub` claim without verifying the signature. It is only used to
 * start the profile read early; the row is discarded unless Supabase Auth
 * confirms the very same user id below.
 */
function decodeJwtSubject(token: string): string {
  const part = token.split(".")[1];
  if (!part) return "";
  try {
    const base64 = part.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as { sub?: unknown };
    return typeof payload.sub === "string" ? payload.sub : "";
  } catch {
    return "";
  }
}

const PROFILE_COLUMNS =
  "id,display_name,full_name,role,status,tenant_id,entrance_ids,extra_permissions,remote_unlock_enabled";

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

    // Legacy gateway JWT verification is disabled for this function. Validate the
    // user's bearer token explicitly with Supabase Auth before trusting the caller.
    const authorization = req.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) return reply({ error: "Sign-in required" }, 401);

    const userClient = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const admin = createClient(supabaseUrl, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // The body is parsed before the session check: parsing is local work, and
    // reading it first lets the controller lookup start while Supabase Auth is
    // still verifying the token. The lookup result is only used once the token
    // is verified, so starting it early exposes nothing.
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return reply({ error: "Invalid JSON body" }, 400);
    }
    const deviceId = body.deviceId;
    if (!validId(deviceId)) return reply({ error: "Invalid device ID" }, 400);

    // A PostgREST builder only issues its request when it is awaited or handed
    // to Promise.all. Wrapping it in Promise.resolve here is what actually
    // starts the HTTP call now, so the read is in flight while Supabase Auth
    // verifies the token instead of starting after it.
    const deviceLookup = Promise.resolve(
      admin
        .from("app_records")
        .select("payload")
        .eq("collection_name", "devices")
        .eq("record_id", deviceId)
        .maybeSingle(),
    );

    // The session check is a network call to Supabase Auth. Starting the
    // profile read beside it removes one serial round trip from every tap, and
    // the result is only trusted when the verified id matches the claim it was
    // fetched for.
    const claimedId = decodeJwtSubject(authorization.slice("Bearer ".length));
    const earlyProfile = claimedId
      ? Promise.resolve(admin.from("profiles").select(PROFILE_COLUMNS).eq("id", claimedId).maybeSingle())
      : null;

    const { data: authData, error: authError } = await userClient.auth.getUser();
    if (authError || !authData.user) return reply({ error: "Invalid user session" }, 401);
    const authUser = authData.user;

    // Only the last minute can affect the rate limit, and only this user's rows.
    // Narrowing the read keeps the critical path short instead of pulling the
    // account's whole command history on every tap.
    const recentLookup = Promise.resolve(
      admin
        .from("app_records")
        .select("payload")
        .eq("collection_name", "unlockCommands")
        .eq("owner_uid", authUser.id)
        .gte("updated_at", new Date(Date.now() - 60_000).toISOString())
        .limit(20),
    );

    const profileLookup = earlyProfile && claimedId === authUser.id
      ? earlyProfile
      : admin.from("profiles").select(PROFILE_COLUMNS).eq("id", authUser.id).maybeSingle();
    const { data: profile, error: profileError } = await profileLookup;
    if (profileError) {
      console.error("Profile lookup failed:", profileError);
      return reply({ error: "Profile lookup failed" }, 500);
    }
    if (!profile || profile.status !== "active") return reply({ error: "Account is not active" }, 403);

    const extras = Array.isArray(profile.extra_permissions) ? profile.extra_permissions : [];
    const role = String(profile.role ?? "");
    const roleGrantsUnlock = ["owner", "parent", "tenant"].includes(role);
    const explicitlyGranted = extras.includes("device.remoteUnlock");
    if (!roleGrantsUnlock && !explicitlyGranted) {
      return reply({ error: "Remote unlock permission denied" }, 403);
    }
    // The per-account Remote Unlock switch is authoritative for every non-owner
    // role. It used to be checked only for tenants, so revoking remote access
    // for a parent account had no effect on the backend.
    if (role !== "owner" && profile.remote_unlock_enabled !== true && !explicitlyGranted) {
      return reply({ error: "Remote access is disabled for this account" }, 403);
    }

    // The tenancy's configured access period applies to every entry method.
    // Evaluating it here, on the server clock at request time, stops a signed-in
    // session or a cached page from unlocking after the end date has passed.
    const tenantId = typeof profile.tenant_id === "string" ? profile.tenant_id : "";
    // The tenancy record, the controller record and the recent-command list are
    // independent of each other, so all three are awaited together. The tenancy
    // read used to be a separate serial round trip sitting directly between the
    // tap and the queued command, which is exactly the latency this path must
    // not spend.
    const tenantLookup = tenantId
      ? Promise.resolve(
        admin
          .from("app_records")
          .select("payload")
          .eq("collection_name", "tenants")
          .eq("record_id", tenantId)
          .maybeSingle(),
      )
      : null;

    const [deviceResult, rateResult, tenantResultRaw] = await Promise.all([
      deviceLookup,
      recentLookup,
      tenantLookup ?? Promise.resolve(null),
    ]);
    const tenantResult = tenantResultRaw as {
      data?: { payload?: unknown } | null;
      error?: unknown;
    } | null;

    if (tenantId) {
      if (tenantResult?.error) {
        console.error("Tenant lookup failed:", tenantResult.error);
        return reply({ error: "Could not verify the access period" }, 500);
      }

      const tenant = (tenantResult?.data?.payload ?? null) as Record<string, unknown> | null;
      if (!tenant) return reply({ error: "The access period could not be verified" }, 403);
      if (tenant.status !== "active") {
        return reply({ error: "Your access has been revoked. Contact the owner." }, 403);
      }
      const validFrom = Date.parse(String(tenant.validFrom ?? ""));
      if (Number.isFinite(validFrom) && validFrom > Date.now() + 60_000) {
        return reply({ error: "Your access period has not started yet." }, 403);
      }
      if (tenant.noExpiry !== true) {
        const validUntil = Date.parse(String(tenant.validUntil ?? ""));
        if (Number.isFinite(validUntil) && validUntil <= Date.now()) {
          return reply({ error: "Your access period has ended. Contact the owner to extend it." }, 403);
        }
      }
    }

    const { data: deviceRecord, error: deviceError } = deviceResult;
    const { data: recentRows, error: rateError } = rateResult;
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
    const entranceAllowed = role === "owner" || assignedEntrances.includes("*") || assignedEntrances.includes(entranceId);
    if (!entranceAllowed) return reply({ error: "You cannot access this entrance" }, 403);

    const lastSeen = Date.parse(String(device.lastSeen ?? ""));
    const ageMs = Date.now() - lastSeen;
    if (device.status !== "online" || !Number.isFinite(lastSeen) || ageMs < -15000 || ageMs > 90000) {
      return reply({ error: "Controller is offline or heartbeat is stale" }, 409);
    }

    const capabilities = (device.capabilities ?? {}) as Record<string, unknown>;
    if (capabilities.remoteUnlock !== true) {
      return reply({ error: "Remote unlock firmware is not enabled on this controller" }, 409);
    }

    // Normalise instead of refusing the unlock: a slightly stale or malformed
    // duration must not make the door unreachable. The clamp matches the value
    // the heartbeat advertises to the controller.
    const configuredDuration = Number(device.unlockDurationMs ?? 3000);
    const duration = Number.isFinite(configuredDuration)
      ? Math.min(Math.max(Math.round(configuredDuration), 500), 10000)
      : 3000;

    // Conservative per-user rate check: maximum five requests in the last minute.
    const cutoff = Date.now() - 60000;
    if (rateError) {
      console.error("Rate-limit check failed:", rateError);
      return reply({ error: "Could not verify request limit" }, 500);
    }
    const recentCount = (recentRows ?? []).filter((row) => {
      const payload = row.payload ?? {};
      const requestedAt = Date.parse(String(payload.requestedAt ?? ""));
      return payload.requestedBy === authUser.id && Number.isFinite(requestedAt) && requestedAt > cutoff;
    }).length;
    if (recentCount >= 5) return reply({ error: "Unlock request limit reached" }, 429);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 20000);
    const commandId = `cmd_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
    const command = {
      commandId,
      deviceId,
      entranceId,
      requestedBy: authUser.id,
      requestedByName: profile.display_name || profile.full_name || authUser.email || "User",
      commandType: "remote-unlock",
      requestedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      status: "pending",
      acknowledgedAt: null,
      result: null,
      errorCode: null,
      isDemo: false,
      unlockDurationMs: duration,
    };

    const { error: insertError } = await admin.from("app_records").insert({
      collection_name: "unlockCommands",
      record_id: commandId,
      owner_uid: authUser.id,
      entrance_id: entranceId,
      payload: command,
      updated_at: now.toISOString(),
    });
    if (insertError) {
      console.error("Unlock command insert failed:", insertError);
      return reply({ error: "Could not create unlock command" }, 500);
    }

    return reply({
      success: true,
      commandId,
      deviceId,
      expiresAt: expiresAt.toISOString(),
      status: "pending",
    });
  } catch (error) {
    console.error("Request unlock error:", error);
    return reply({ error: "Internal server error" }, 500);
  }
});