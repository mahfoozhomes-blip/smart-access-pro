/** Structural admin client so tests can supply a small in-memory fake. */
export type ProximityRepairAdmin = { from: (table: string) => any };

export type ProximityInventoryPeer = { id: string; irk: string };

export type ProximityCredentialRow = {
  record_id: string;
  payload: Record<string, unknown> | null;
  updated_at: string | null;
};

export function normalizeBleId(value: unknown): string {
  return String(value ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 64);
}

export function formatProximityDisplayAddress(value: unknown): string {
  const raw = String(value ?? "").trim().toUpperCase().slice(0, 64);
  const compact = normalizeBleId(raw);
  if (/^[0-9A-F]{12}$/.test(compact) && !raw.includes(":")) {
    return compact.match(/.{2}/g)!.join(":");
  }
  return raw;
}

/**
 * Cancels pending delete/clear proximity commands that were queued before a
 * phone was freshly enrolled. Without this, a delete queued while the
 * controller was offline can run after re-enrollment and erase the new peer.
 */
export async function cancelStaleProximityDeleteCommands(
  admin: ProximityRepairAdmin,
  options: {
    deviceId: string;
    bleId: string;
    nowIso: string;
    beforeIso?: string;
  },
): Promise<void> {
  const normalizedId = normalizeBleId(options.bleId);
  if (!options.deviceId || normalizedId.length < 4) return;
  const { data, error } = await admin
    .from("app_records")
    .select("record_id,payload")
    .eq("collection_name", "enrollmentCommands")
    .filter("payload->>deviceId", "eq", options.deviceId)
    .filter("payload->>status", "eq", "pending")
    .limit(100);
  if (error) {
    console.error("Stale proximity delete lookup failed:", error);
    return;
  }
  const beforeMs = Date.parse(String(options.beforeIso ?? options.nowIso));
  const targets: Array<{ recordId: string; payload: Record<string, unknown> }> = [];
  for (const row of data ?? []) {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    if (payload.deviceId !== options.deviceId || payload.status !== "pending") continue;
    const commandType = String(payload.commandType ?? "");
    if (commandType === "delete-proximity") {
      const targetId = normalizeBleId(payload.bleAddress ?? payload.bleId);
      if (targetId !== normalizedId) continue;
      targets.push({ recordId: row.record_id, payload });
    } else if (commandType === "clear-proximity") {
      const requestedMs = Date.parse(String(payload.requestedAt ?? ""));
      if (!Number.isFinite(beforeMs) || !Number.isFinite(requestedMs) || requestedMs > beforeMs) continue;
      targets.push({ recordId: row.record_id, payload });
    }
  }
  for (const target of targets) {
    const { error: cancelError } = await admin
      .from("app_records")
      .update({
        payload: {
          ...target.payload,
          status: "cancelled",
          result: "cancelled",
          errorCode: "superseded-by-enrollment",
          cancelledAt: options.nowIso,
        },
        updated_at: options.nowIso,
      })
      .eq("collection_name", "enrollmentCommands")
      .eq("record_id", target.recordId)
      .filter("payload->>status", "eq", "pending");
    if (cancelError) {
      console.error("Stale proximity delete cancel failed:", cancelError);
    }
  }
}

/**
 * Backfills a missing IRK onto an existing enrolled phone, and repairs a
 * missing row from controller inventory only when the phone matches a
 * completed enroll-proximity command or a pairing link. The NimBLE bond store
 * can hold stale or non-enrolled phones, so unmatched peers are ignored and
 * cannot create phantom rows.
 */
export async function repairProximityCredentialsFromInventory(
  admin: ProximityRepairAdmin,
  options: {
    deviceId: string;
    ownerUid: string;
    entranceId: string;
    nowIso: string;
    inventoryProximity: ProximityInventoryPeer[];
    tombstonedProximity: Set<string>;
    profilesById: Map<string, unknown>;
    tenantPayloads: Map<string, unknown>;
    proximityRows: ProximityCredentialRow[];
  },
): Promise<void> {
  const {
    deviceId,
    ownerUid,
    entranceId,
    nowIso,
    inventoryProximity,
    tombstonedProximity,
    profilesById,
    tenantPayloads,
    proximityRows,
  } = options;

  const proximityRowsById = new Map<string, ProximityCredentialRow>();
  const proximityRowsByIrk = new Map<string, ProximityCredentialRow>();
  for (const row of proximityRows) {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    const id = normalizeBleId(payload.bleAddress ?? payload.bleId ?? payload.irk);
    if (id) proximityRowsById.set(id, row);
    const irk = String(payload.irk ?? "").trim().toUpperCase().replace(/[^0-9A-F]/g, "");
    if (/^[0-9A-F]{32}$/.test(irk)) proximityRowsByIrk.set(irk, row);
  }
  const normalizeIrk = (value: unknown): string => {
    const clean = String(value ?? "").trim().toUpperCase().replace(/[^0-9A-F]/g, "");
    return /^[0-9A-F]{32}$/.test(clean) ? clean : "";
  };
  const missingPeers: ProximityInventoryPeer[] = [];
  for (const peer of inventoryProximity.slice(0, 128)) {
    if (peer.id.length < 4 || tombstonedProximity.has(peer.id)) continue;
    const peerIrk = normalizeIrk(peer.irk);
    const existingRow = proximityRowsById.get(peer.id) ??
      (peerIrk ? proximityRowsByIrk.get(peerIrk) : undefined);
    if (!existingRow) {
      missingPeers.push({ id: peer.id, irk: peerIrk });
      continue;
    }
    const payload = (existingRow.payload ?? {}) as Record<string, unknown>;
    const currentIrk = normalizeIrk(payload.irk);
    if (peerIrk && currentIrk !== peerIrk) {
      const nextPayload: Record<string, unknown> = { ...payload, irk: peerIrk };
      const { error: irkError } = await admin
        .from("app_records")
        .update({ payload: nextPayload, updated_at: nowIso })
        .eq("collection_name", "proximityCredentials")
        .eq("record_id", existingRow.record_id);
      if (irkError) {
        console.error("Proximity IRK backfill failed:", irkError);
      } else {
        existingRow.payload = nextPayload;
        proximityRowsByIrk.set(peerIrk, existingRow);
        const existingId = normalizeBleId(nextPayload.bleAddress ?? nextPayload.bleId ?? peer.id);
        if (existingId) proximityRowsById.set(existingId, existingRow);
      }
    }
  }

  if (missingPeers.length === 0) return;

  const [completedCommands, pairingLinks] = await Promise.all([
    Promise.resolve(
      admin
        .from("app_records")
        .select("record_id,payload")
        .eq("collection_name", "enrollmentCommands")
        .filter("payload->>deviceId", "eq", deviceId)
        .filter("payload->>commandType", "eq", "enroll-proximity")
        .filter("payload->>status", "eq", "completed")
        .order("updated_at", { ascending: false })
        .limit(200),
    ),
    Promise.resolve(
      admin
        .from("app_records")
        .select("record_id,payload")
        .eq("collection_name", "proximityEnrollLinks")
        .filter("payload->>deviceId", "eq", deviceId)
        .order("updated_at", { ascending: false })
        .limit(200),
    ),
  ]);
  if (completedCommands.error) {
    console.error("Proximity command repair lookup failed:", completedCommands.error);
  }
  if (pairingLinks.error) {
    console.error("Proximity link repair lookup failed:", pairingLinks.error);
  }

  // Only a completed enroll command or a real pairing link can restore a
  // missing row. Commands are registered last so their newer data wins over an
  // older link for the same phone.
  const sourcesById = new Map<string, Record<string, unknown>>();
  const registerSource = (rawId: unknown, source: Record<string, unknown>) => {
    const id = normalizeBleId(rawId);
    if (id.length >= 4) sourcesById.set(id, source);
  };
  for (const row of pairingLinks.data ?? []) {
    const link = (row.payload ?? {}) as Record<string, unknown>;
    if (link.deviceId !== deviceId) continue;
    if (link.status !== "consumed" && link.status !== "active") continue;
    registerSource(link.bleAddress ?? link.bleId, link);
    const linkProximityId = String(link.proximityId ?? "");
    if (linkProximityId.startsWith("prox_")) {
      registerSource(linkProximityId.slice(5), link);
    }
  }
  for (const row of completedCommands.data ?? []) {
    const command = (row.payload ?? {}) as Record<string, unknown>;
    if (
      command.deviceId !== deviceId ||
      command.commandType !== "enroll-proximity" ||
      command.status !== "completed"
    ) continue;
    registerSource(command.bleAddress ?? command.bleId, command);
  }

  const candidatePeers = missingPeers.filter((peer) => sourcesById.has(peer.id));
  if (candidatePeers.length === 0) return;

  type DirectRow = {
    record_id: string;
    payload: Record<string, unknown> | null;
    updated_at: string | null;
    owner_uid: string | null;
    entrance_id: string | null;
  };
  const directRowsResult = await admin
    .from("app_records")
    .select("record_id,payload,updated_at,owner_uid,entrance_id")
    .eq("collection_name", "proximityCredentials")
    .in("record_id", candidatePeers.map((peer) => `prox_${peer.id}`));
  if (directRowsResult.error) {
    console.error("Proximity repair row lookup failed:", directRowsResult.error);
  }
  const directRows = new Map<string, DirectRow>();
  for (const row of (directRowsResult.data ?? []) as DirectRow[]) {
    directRows.set(row.record_id, row);
  }

  // Existence check for assignees that were not in the loaded maps. A
  // credential row is often the only reason its assignee would appear in those
  // maps, so a missing row must not make a live user look deleted.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const assigneeExistsCache = new Map<string, Promise<boolean>>();
  const assigneeExists = (id: string): Promise<boolean> => {
    if (profilesById.has(id) || tenantPayloads.has(id)) return Promise.resolve(true);
    const cached = assigneeExistsCache.get(id);
    if (cached) return cached;
    const lookup = (async () => {
      if (UUID_RE.test(id)) {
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
    })();
    assigneeExistsCache.set(id, lookup);
    return lookup;
  };

  for (const peer of candidatePeers) {
    const meta = sourcesById.get(peer.id) ?? {};
    const assignedUserId = String(meta.assignedUserId ?? "").trim();
    // Never recreate a credential for a deleted user or tenancy.
    if (assignedUserId && !(await assigneeExists(assignedUserId))) continue;
    const proximityId = `prox_${peer.id}`;
    const directRow = directRows.get(proximityId);
    // The bond key reported by the controller is authoritative. A command or
    // link IRK can be stale, so it is used only when the controller reports no
    // valid IRK for this peer.
    const inventoryIrk = /^[0-9A-F]{32}$/.test(peer.irk) ? peer.irk : "";
    const sourceIrkRaw = String(meta.irk ?? "")
      .trim().toUpperCase().replace(/[^0-9A-F]/g, "");
    const sourceIrk = /^[0-9A-F]{32}$/.test(sourceIrkRaw) ? sourceIrkRaw : "";
    const rowEntranceId = String(meta.entranceId ?? entranceId ?? "").trim() || entranceId;
    if (directRow) {
      const payload = (directRow.payload ?? {}) as Record<string, unknown>;
      const currentIrkRaw = String(payload.irk ?? "")
        .trim().toUpperCase().replace(/[^0-9A-F]/g, "");
      const currentIrk = /^[0-9A-F]{32}$/.test(currentIrkRaw) ? currentIrkRaw : "";
      // Precedence: controller inventory, then the key already stored on the
      // row, then the command/link key. A stale command or link IRK must never
      // replace a valid stored key.
      const irk = inventoryIrk || currentIrk || sourceIrk;
      const nextPayload: Record<string, unknown> = {
        ...payload,
        ...(irk && currentIrk !== irk ? { irk } : {}),
        ...(!payload.assignedUserId && assignedUserId ? { assignedUserId } : {}),
        ...(!payload.assignedName && typeof meta.assignedName === "string"
          ? { assignedName: meta.assignedName }
          : {}),
        ...(!payload.label && typeof meta.label === "string"
          ? { label: meta.label }
          : {}),
      };
      const needsColumnRepair =
        directRow.owner_uid !== ownerUid ||
        directRow.entrance_id !== (rowEntranceId || null);
      const payloadChanged = JSON.stringify(nextPayload) !== JSON.stringify(payload);
      if (payloadChanged || needsColumnRepair) {
        const { error: repairError } = await admin
          .from("app_records")
          .update({
            ...(payloadChanged ? { payload: nextPayload } : {}),
            ...(needsColumnRepair
              ? { owner_uid: ownerUid, entrance_id: rowEntranceId || null }
              : {}),
            updated_at: nowIso,
          })
          .eq("collection_name", "proximityCredentials")
          .eq("record_id", proximityId);
        if (repairError) {
          console.error("Proximity credential inventory repair failed:", repairError);
          continue;
        }
        console.log("Repaired proximity credential from controller inventory:", {
          proximityId,
          bleAddress: formatProximityDisplayAddress(peer.id),
          irkRepaired: Boolean(irk && currentIrk !== irk),
          columnsRepaired: needsColumnRepair,
        });
      }
      const repairedRow: ProximityCredentialRow = {
        record_id: proximityId,
        payload: nextPayload,
        updated_at: nowIso,
      };
      if (!proximityRowsById.has(peer.id)) proximityRows.push(repairedRow);
      proximityRowsById.set(peer.id, repairedRow);
      if (irk) proximityRowsByIrk.set(irk, repairedRow);
      continue;
    }

    const irk = inventoryIrk || sourceIrk;
    const record: Record<string, unknown> = {
      proximityId,
      bleAddress: formatProximityDisplayAddress(meta.bleAddress ?? peer.id),
      ...(irk ? { irk } : {}),
      label: String(meta.label ?? meta.assignedName ?? "Bluetooth Phone").slice(0, 80),
      assignedUserId: assignedUserId || null,
      assignedName: String(meta.assignedName ?? "Unassigned").slice(0, 120),
      role: String(meta.role ?? "tenant"),
      entranceId: rowEntranceId,
      registeredAt: typeof meta.registeredAt === "string" && meta.registeredAt
        ? meta.registeredAt
        : nowIso,
      enabled: true,
      suspendedForAccess: false,
      source: "device",
    };
    const { error: createError } = await admin
      .from("app_records")
      .upsert(
        {
          collection_name: "proximityCredentials",
          record_id: proximityId,
          owner_uid: ownerUid,
          entrance_id: rowEntranceId || null,
          payload: record,
          updated_at: nowIso,
        },
        { onConflict: "collection_name,record_id" },
      );
    if (createError) {
      console.error("Proximity credential inventory create failed:", createError);
      continue;
    }
    await cancelStaleProximityDeleteCommands(admin, {
      deviceId,
      bleId: peer.id,
      nowIso,
    });
    const createdRow: ProximityCredentialRow = {
      record_id: proximityId,
      payload: record,
      updated_at: nowIso,
    };
    proximityRows.push(createdRow);
    proximityRowsById.set(peer.id, createdRow);
    if (irk) proximityRowsByIrk.set(irk, createdRow);
    console.log("Created proximity credential from controller inventory:", {
      proximityId,
      bleAddress: formatProximityDisplayAddress(peer.id),
      irkSaved: Boolean(irk),
    });
  }
}
