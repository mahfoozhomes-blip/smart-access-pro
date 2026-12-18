import { describe, expect, it } from 'vitest';
import {
  repairProximityCredentialsFromInventory,
  type ProximityCredentialRow,
} from '../../supabase/functions/device-heartbeat/proximityRepair';

type FakeRow = {
  collection_name: string;
  record_id: string;
  owner_uid?: string | null;
  entrance_id?: string | null;
  payload: Record<string, unknown> | null;
  updated_at?: string | null;
};

function createFakeAdmin(initial: FakeRow[]) {
  const rows = initial.map((row) => ({
    ...row,
    payload: row.payload ? { ...row.payload } : row.payload,
  }));
  const upserts: FakeRow[] = [];
  const updates: Array<{ record_id: string; patch: Record<string, unknown> }> = [];

  class Query {
    private eqs: Array<[string, unknown]> = [];
    private filters: Array<[string, unknown]> = [];
    private inFilter: { col: string; values: unknown[] } | null = null;
    private action: 'select' | 'update' | 'upsert' = 'select';
    private patch: Record<string, unknown> | null = null;
    private upsertRow: FakeRow | null = null;

    constructor(private table: string) {}

    select() {
      return this;
    }

    eq(col: string, val: unknown) {
      this.eqs.push([col, val]);
      return this;
    }

    filter(expr: string, _op: string, val: unknown) {
      this.filters.push([expr, val]);
      return this;
    }

    in(col: string, values: unknown[]) {
      this.inFilter = { col, values };
      return this;
    }

    order() {
      return this;
    }

    limit() {
      return this;
    }

    maybeSingle() {
      return {
        then: (resolve: (value: unknown) => void, reject?: (reason: unknown) => void) =>
          this.execute().then((result) => {
            const data = Array.isArray(result.data) ? result.data[0] ?? null : result.data;
            resolve({ data, error: result.error });
          }, reject),
      };
    }

    update(patch: Record<string, unknown>) {
      this.action = 'update';
      this.patch = patch;
      return this;
    }

    upsert(row: FakeRow) {
      this.action = 'upsert';
      this.upsertRow = row;
      return this;
    }

    private matches(row: FakeRow): boolean {
      for (const [col, val] of this.eqs) {
        if ((row as Record<string, unknown>)[col] !== val) return false;
      }
      for (const [expr, val] of this.filters) {
        const match = /^payload->>(.+)$/.exec(expr);
        const actual = match
          ? row.payload?.[match[1]]
          : (row as Record<string, unknown>)[expr];
        if (actual !== val) return false;
      }
      if (this.inFilter) {
        const actual = (row as Record<string, unknown>)[this.inFilter.col];
        if (!this.inFilter.values.includes(actual)) return false;
      }
      return true;
    }

    async execute() {
      if (this.action === 'upsert' && this.upsertRow) {
        const row = {
          ...this.upsertRow,
          payload: this.upsertRow.payload ? { ...this.upsertRow.payload } : null,
        };
        upserts.push(row);
        const index = rows.findIndex(
          (item) =>
            item.collection_name === row.collection_name &&
            item.record_id === row.record_id,
        );
        if (index >= 0) rows[index] = row;
        else rows.push(row);
        return { data: null, error: null };
      }
      if (this.action === 'update' && this.patch) {
        const matched = rows.filter((row) => this.matches(row));
        for (const row of matched) {
          Object.assign(row, this.patch);
          if (this.patch.payload && typeof this.patch.payload === 'object') {
            row.payload = { ...(this.patch.payload as Record<string, unknown>) };
          }
          updates.push({ record_id: row.record_id, patch: this.patch });
        }
        return { data: matched, error: null };
      }
      const data = rows
        .filter((row) => this.matches(row))
        .map((row) => ({
          ...row,
          payload: row.payload ? { ...row.payload } : row.payload,
        }));
      return { data, error: null };
    }

    then(resolve: (value: unknown) => void, reject?: (reason: unknown) => void) {
      return this.execute().then(resolve, reject);
    }
  }

  return {
    admin: { from: (table: string) => new Query(table) },
    rows,
    upserts,
    updates,
  };
}

const OWNER = 'owner_1';
const ENTRANCE = 'ent_1';
const DEVICE = 'esp32-test';
const NOW = '2026-12-17T12:00:00.000Z';
const INVENTORY_IRK = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const STALE_IRK = '00000000000000000000000000000001';

function options(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: DEVICE,
    ownerUid: OWNER,
    entranceId: ENTRANCE,
    nowIso: NOW,
    inventoryProximity: [] as Array<{ id: string; irk: string }>,
    tombstonedProximity: new Set<string>(),
    profilesById: new Map<string, unknown>([['user_1', { status: 'active' }]]),
    tenantPayloads: new Map<string, unknown>(),
    proximityRows: [] as ProximityCredentialRow[],
    ...overrides,
  };
}

describe('device-heartbeat inventory proximity repair', () => {
  it('creates a missing row from a completed enroll-proximity command', async () => {
    const db = createFakeAdmin([
      {
        collection_name: 'enrollmentCommands',
        record_id: 'cmd_1',
        payload: {
          commandId: 'cmd_1',
          deviceId: DEVICE,
          commandType: 'enroll-proximity',
          status: 'completed',
          bleAddress: 'A0:D7:22:B2:10:59',
          irk: STALE_IRK,
          label: 'Front phone',
          assignedUserId: 'user_1',
          assignedName: 'Alice',
          role: 'tenant',
          entranceId: ENTRANCE,
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: 'A0D722B21059', irk: INVENTORY_IRK }],
        proximityRows,
      }),
    );

    const created = db.rows.find(
      (row) =>
        row.collection_name === 'proximityCredentials' &&
        row.record_id === 'prox_A0D722B21059',
    );
    expect(created).toBeDefined();
    expect(created?.owner_uid).toBe(OWNER);
    expect(created?.entrance_id).toBe(ENTRANCE);
    expect(created?.payload?.irk).toBe(INVENTORY_IRK);
    expect(created?.payload?.label).toBe('Front phone');
    expect(created?.payload?.assignedUserId).toBe('user_1');
    expect(proximityRows).toHaveLength(1);
    expect(proximityRows[0].record_id).toBe('prox_A0D722B21059');
  });

  it('creates a missing row from a consumed pairing link', async () => {
    const db = createFakeAdmin([
      {
        collection_name: 'proximityEnrollLinks',
        record_id: 'plink_1',
        payload: {
          linkId: 'plink_1',
          deviceId: DEVICE,
          status: 'consumed',
          bleAddress: '0C:7D:B0:4D:7F:95',
          irk: STALE_IRK,
          label: 'Bob phone',
          assignedUserId: 'user_1',
          assignedName: 'Bob',
          role: 'tenant',
          entranceId: ENTRANCE,
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: '0C7DB04D7F95', irk: INVENTORY_IRK }],
        proximityRows,
      }),
    );

    const created = db.rows.find(
      (row) =>
        row.collection_name === 'proximityCredentials' &&
        row.record_id === 'prox_0C7DB04D7F95',
    );
    expect(created).toBeDefined();
    expect(created?.payload?.irk).toBe(INVENTORY_IRK);
    expect(created?.payload?.label).toBe('Bob phone');
    expect(created?.payload?.assignedName).toBe('Bob');
    expect(proximityRows).toHaveLength(1);
  });

  it('creates a missing row when the assignee exists only in the database', async () => {
    const db = createFakeAdmin([
      {
        collection_name: 'tenants',
        record_id: 'ten_1',
        payload: { tenantId: 'ten_1', name: 'Bob', status: 'active' },
      },
      {
        collection_name: 'enrollmentCommands',
        record_id: 'cmd_1',
        payload: {
          commandId: 'cmd_1',
          deviceId: DEVICE,
          commandType: 'enroll-proximity',
          status: 'completed',
          bleAddress: 'A0:D7:22:B2:10:59',
          irk: STALE_IRK,
          label: 'Bob phone',
          assignedUserId: 'ten_1',
          assignedName: 'Bob',
          role: 'tenant',
          entranceId: ENTRANCE,
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: 'A0D722B21059', irk: INVENTORY_IRK }],
        profilesById: new Map<string, unknown>(),
        tenantPayloads: new Map<string, unknown>(),
        proximityRows,
      }),
    );

    const created = db.rows.find(
      (row) =>
        row.collection_name === 'proximityCredentials' &&
        row.record_id === 'prox_A0D722B21059',
    );
    expect(created).toBeDefined();
    expect(created?.payload?.irk).toBe(INVENTORY_IRK);
    expect(created?.payload?.assignedUserId).toBe('ten_1');
    expect(proximityRows).toHaveLength(1);
  });

  it('skips a missing row when the assignee was deleted', async () => {
    const db = createFakeAdmin([
      {
        collection_name: 'enrollmentCommands',
        record_id: 'cmd_1',
        payload: {
          commandId: 'cmd_1',
          deviceId: DEVICE,
          commandType: 'enroll-proximity',
          status: 'completed',
          bleAddress: 'A0:D7:22:B2:10:59',
          label: 'Deleted phone',
          assignedUserId: 'ten_deleted',
          assignedName: 'Gone',
          role: 'tenant',
          entranceId: ENTRANCE,
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: 'A0D722B21059', irk: INVENTORY_IRK }],
        profilesById: new Map<string, unknown>(),
        tenantPayloads: new Map<string, unknown>(),
        proximityRows,
      }),
    );

    expect(db.upserts).toHaveLength(0);
    expect(
      db.rows.some((row) => row.collection_name === 'proximityCredentials'),
    ).toBe(false);
    expect(proximityRows).toHaveLength(0);
  });

  it('does not recreate a tombstoned phone', async () => {
    const db = createFakeAdmin([
      {
        collection_name: 'enrollmentCommands',
        record_id: 'cmd_1',
        payload: {
          commandId: 'cmd_1',
          deviceId: DEVICE,
          commandType: 'enroll-proximity',
          status: 'completed',
          bleAddress: 'A0:D7:22:B2:10:59',
          label: 'Front phone',
          assignedUserId: 'user_1',
          assignedName: 'Alice',
          role: 'tenant',
          entranceId: ENTRANCE,
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: 'A0D722B21059', irk: INVENTORY_IRK }],
        tombstonedProximity: new Set(['A0D722B21059']),
        proximityRows,
      }),
    );

    expect(db.upserts).toHaveLength(0);
    expect(
      db.rows.some((row) => row.collection_name === 'proximityCredentials'),
    ).toBe(false);
    expect(proximityRows).toHaveLength(0);
  });

  it('ignores a stale unmatched controller bond', async () => {
    const db = createFakeAdmin([
      {
        collection_name: 'enrollmentCommands',
        record_id: 'cmd_other',
        payload: {
          commandId: 'cmd_other',
          deviceId: DEVICE,
          commandType: 'enroll-proximity',
          status: 'completed',
          bleAddress: '11:22:33:44:55:66',
          label: 'Other phone',
          assignedUserId: 'user_1',
          assignedName: 'Alice',
          role: 'tenant',
          entranceId: ENTRANCE,
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: 'A0D722B21059', irk: INVENTORY_IRK }],
        proximityRows,
      }),
    );

    expect(db.upserts).toHaveLength(0);
    expect(
      db.rows.some((row) => row.collection_name === 'proximityCredentials'),
    ).toBe(false);
    expect(proximityRows).toHaveLength(0);
  });

  it('backfills an existing row IRK from controller inventory, not a stale payload IRK', async () => {
    const staleExisting = '00000000000000000000000000000002';
    const db = createFakeAdmin([
      {
        collection_name: 'proximityCredentials',
        record_id: 'prox_A0D722B21059',
        owner_uid: OWNER,
        entrance_id: ENTRANCE,
        updated_at: NOW,
        payload: {
          proximityId: 'prox_A0D722B21059',
          bleAddress: 'A0:D7:22:B2:10:59',
          irk: staleExisting,
          label: 'Front phone',
          assignedUserId: 'user_1',
          assignedName: 'Alice',
          role: 'tenant',
          entranceId: ENTRANCE,
          enabled: true,
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [{
      record_id: 'prox_A0D722B21059',
      updated_at: NOW,
      payload: {
        proximityId: 'prox_A0D722B21059',
        bleAddress: 'A0:D7:22:B2:10:59',
        irk: staleExisting,
        label: 'Front phone',
        assignedUserId: 'user_1',
        assignedName: 'Alice',
        role: 'tenant',
        entranceId: ENTRANCE,
        enabled: true,
      },
    }];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: 'A0D722B21059', irk: INVENTORY_IRK }],
        proximityRows,
      }),
    );

    expect(proximityRows[0].payload?.irk).toBe(INVENTORY_IRK);
    const stored = db.rows.find(
      (row) =>
        row.collection_name === 'proximityCredentials' &&
        row.record_id === 'prox_A0D722B21059',
    );
    expect(stored?.payload?.irk).toBe(INVENTORY_IRK);
  });

  it('keeps a stored IRK when inventory has no IRK and the command carries a stale one', async () => {
    const storedIrk = '00000000000000000000000000000003';
    const db = createFakeAdmin([
      {
        collection_name: 'proximityCredentials',
        record_id: 'prox_A0D722B21059',
        owner_uid: OWNER,
        entrance_id: ENTRANCE,
        updated_at: NOW,
        payload: {
          proximityId: 'prox_A0D722B21059',
          bleAddress: 'A0:D7:22:B2:10:59',
          irk: storedIrk,
          label: 'Front phone',
          assignedUserId: 'user_1',
          assignedName: 'Alice',
          role: 'tenant',
          entranceId: ENTRANCE,
          registeredAt: NOW,
          enabled: true,
          suspendedForAccess: false,
          source: 'device',
        },
      },
      {
        collection_name: 'enrollmentCommands',
        record_id: 'cmd_1',
        payload: {
          commandId: 'cmd_1',
          deviceId: DEVICE,
          commandType: 'enroll-proximity',
          status: 'completed',
          bleAddress: 'A0:D7:22:B2:10:59',
          irk: STALE_IRK,
          label: 'Front phone',
          assignedUserId: 'user_1',
          assignedName: 'Alice',
          role: 'tenant',
          entranceId: ENTRANCE,
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: 'A0D722B21059', irk: '' }],
        proximityRows,
      }),
    );

    const stored = db.rows.find(
      (row) =>
        row.collection_name === 'proximityCredentials' &&
        row.record_id === 'prox_A0D722B21059',
    );
    expect(stored?.payload?.irk).toBe(storedIrk);
    expect(
      db.rows.some(
        (row) =>
          row.collection_name === 'proximityCredentials' &&
          row.payload?.irk === STALE_IRK,
      ),
    ).toBe(false);
  });

  it('cancels a pending delete-proximity command when restoring a missing row', async () => {
    const db = createFakeAdmin([
      {
        collection_name: 'enrollmentCommands',
        record_id: 'cmd_1',
        payload: {
          commandId: 'cmd_1',
          deviceId: DEVICE,
          commandType: 'enroll-proximity',
          status: 'completed',
          bleAddress: 'A0:D7:22:B2:10:59',
          irk: STALE_IRK,
          label: 'Front phone',
          assignedUserId: 'user_1',
          assignedName: 'Alice',
          role: 'tenant',
          entranceId: ENTRANCE,
        },
      },
      {
        collection_name: 'enrollmentCommands',
        record_id: 'cmd_delete',
        payload: {
          commandId: 'cmd_delete',
          deviceId: DEVICE,
          commandType: 'delete-proximity',
          status: 'pending',
          bleAddress: 'A0:D7:22:B2:10:59',
          requestedAt: '2026-12-17T11:59:00.000Z',
        },
      },
    ]);
    const proximityRows: ProximityCredentialRow[] = [];

    await repairProximityCredentialsFromInventory(
      db.admin,
      options({
        inventoryProximity: [{ id: 'A0D722B21059', irk: INVENTORY_IRK }],
        proximityRows,
      }),
    );

    expect(proximityRows).toHaveLength(1);
    const pendingDelete = db.rows.find((row) => row.record_id === 'cmd_delete');
    expect(pendingDelete?.payload?.status).toBe('cancelled');
    expect(pendingDelete?.payload?.errorCode).toBe('superseded-by-enrollment');
  });
});
