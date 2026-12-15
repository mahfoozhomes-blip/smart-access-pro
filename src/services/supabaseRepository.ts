import { supabase } from '../lib/supabaseClient';
import type { AppUser, CollectionMap, CollectionName, Role } from '../lib/types';
import { ID_FIELD, type Repository } from './repository';

type ProfileStatus = 'pending' | 'active' | 'disabled' | null;

const EVENT_FETCH_LIMIT = 2000;
const DELETE_BATCH_SIZE = 100;

type ProfileRow = {
  id: string;
  email: string | null;
  display_name: string | null;
  full_name: string | null;
  phone: string | null;
  role: string;
  status: string;
  entrance_ids: string[] | null;
  camera_ids: string[] | null;
  extra_permissions: string[] | null;
  remote_unlock_enabled: boolean | null;
  tenant_id: string | null;
  is_demo: boolean | null;
  created_at: string | null;
};

export class SupabaseRepository implements Repository {
  readonly mode = 'supabase' as const;

  async getCurrentProfileStatus(): Promise<ProfileStatus> {
    const uid = await this.currentUid();
    const { data, error } = await supabase
      .from('profiles')
      .select('status')
      .eq('id', uid)
      .maybeSingle();
    if (error) throw error;
    return (data?.status as ProfileStatus | undefined) ?? null;
  }

  async getAll<K extends CollectionName>(name: K): Promise<CollectionMap[K][]> {
    if (name === 'users') {
      const { data, error } = await supabase.from('profiles').select('*');
      if (error) throw error;
      return (data ?? []).map((row) => mapProfile(row as ProfileRow)) as CollectionMap[K][];
    }

    let query = supabase
      .from('app_records')
      .select('payload')
      .eq('collection_name', name);
    // Access logs are the only collection that grows forever. Newest-first with
    // a hard cap keeps first paint fast; the retention job bounds the table too.
    if (name === 'accessEvents') {
      query = query.order('updated_at', { ascending: false }).limit(EVENT_FETCH_LIMIT);
    }
    const { data, error } = await query;
    if (error) throw error;
    return (data ?? []).map((row) => row.payload as CollectionMap[K]);
  }

  async get<K extends CollectionName>(name: K, id: string): Promise<CollectionMap[K] | null> {
    if (name === 'users') {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      return data ? (mapProfile(data as ProfileRow) as CollectionMap[K]) : null;
    }

    const { data, error } = await supabase
      .from('app_records')
      .select('payload')
      .eq('collection_name', name)
      .eq('record_id', id)
      .maybeSingle();
    if (error) throw error;
    return data?.payload ? (data.payload as CollectionMap[K]) : null;
  }

  async set<K extends CollectionName>(name: K, id: string, value: CollectionMap[K]): Promise<void> {
    if (name === 'users') {
      const { error } = await supabase
        .from('profiles')
        .upsert(profileToRow(value as AppUser), { onConflict: 'id' });
      if (error) throw error;
      return;
    }
    await this.writeRecord(name, id, value);
  }

  async update<K extends CollectionName>(
    name: K,
    id: string,
    patch: Partial<CollectionMap[K]>,
  ): Promise<void> {
    if (name === 'users') {
      const { error } = await supabase
        .from('profiles')
        .update(profilePatchToRow(patch as Partial<AppUser>))
        .eq('id', id);
      if (error) throw error;
      return;
    }

    const existing = await this.get(name, id);
    if (!existing) {
      throw new Error(`Cannot update ${name}: record ${id} was not found or is not accessible.`);
    }

    const merged = {
      ...(existing as unknown as Record<string, unknown>),
      ...(patch as Record<string, unknown>),
    } as unknown as CollectionMap[K];
    await this.writeRecord(name, id, merged);
  }

  async remove(name: CollectionName, id: string): Promise<void> {
    // A physical credential can exist under several record IDs (a controller
    // import plus a website-created row). Removing one ID must remove every
    // duplicate that describes the same card or sensor slot, otherwise the
    // deleted card reappears after the next heartbeat.
    if (name === 'rfidCards' || name === 'fingerprintRecords' || name === 'proximityCredentials') {
      const { data: rows, error: readError } = await supabase
        .from('app_records')
        .select('record_id,payload')
        .eq('collection_name', name);
      if (readError) throw readError;
      const target = (rows ?? []).find((row) => String((row as { record_id: string }).record_id) === id);
      const targetPayload = (target as { payload?: Record<string, unknown> } | undefined)?.payload ?? {};
      const idsToDelete = new Set<string>([id]);
      if (name === 'rfidCards') {
        const targetUid = String(targetPayload.uid ?? '');
        for (const row of rows ?? []) {
          const payload = (row as { payload?: Record<string, unknown> }).payload ?? {};
          if (targetUid && String(payload.uid ?? '') === targetUid) {
            idsToDelete.add(String((row as { record_id: string }).record_id));
          }
        }
      } else if (name === 'fingerprintRecords') {
        const targetSlot = Number(targetPayload.sensorTemplateId);
        for (const row of rows ?? []) {
          const payload = (row as { payload?: Record<string, unknown> }).payload ?? {};
          if (Number.isInteger(targetSlot) && Number(payload.sensorTemplateId) === targetSlot) {
            idsToDelete.add(String((row as { record_id: string }).record_id));
          }
        }
      } else {
        const targetAddress = String(targetPayload.bleAddress ?? '');
        for (const row of rows ?? []) {
          const payload = (row as { payload?: Record<string, unknown> }).payload ?? {};
          if (targetAddress && String(payload.bleAddress ?? '') === targetAddress) {
            idsToDelete.add(String((row as { record_id: string }).record_id));
          }
        }
      }
      const { error } = await supabase
        .from('app_records')
        .delete()
        .eq('collection_name', name)
        .in('record_id', [...idsToDelete]);
      if (error) throw error;
      return;
    }

    if (name === 'users') {
      // The profile row is the app-level user record. Deleting it revokes the
      // person's access immediately; the identity provider account itself is
      // separate and is never touched from the browser. Row-level security still
      // decides whether this caller may delete the row.
      const { error } = await supabase.from('profiles').delete().eq('id', id);
      if (error) throw error;
      return;
    }
    const { error } = await supabase
      .from('app_records')
      .delete()
      .eq('collection_name', name)
      .eq('record_id', id);
    if (error) throw error;
  }

  async removeMany(name: CollectionName, ids: string[]): Promise<string[]> {
    if (name === 'users') {
      throw new Error('User accounts must be removed through a secure account-management process.');
    }
    const unique = [...new Set(ids)].filter(Boolean);
    if (unique.length === 0) return [];

    // Access logs are deleted by one SQL statement: "Select All" cannot leave
    // half the rows gone if the connection drops, and it avoids URL limits.
    // RLS still applies because the function is SECURITY INVOKER.
    if (name === 'accessEvents') {
      const { data, error } = await supabase.rpc('delete_access_events', { p_ids: unique });
      if (error) throw error;
      return ((data ?? []) as unknown[])
        .map((row) =>
          typeof row === 'string'
            ? row
            : String((row as { record_id?: string }).record_id ?? ''),
        )
        .filter(Boolean);
    }

    const removed: string[] = [];
    // Fallback for any future collection: keep each request below URL limits.
    for (let index = 0; index < unique.length; index += DELETE_BATCH_SIZE) {
      const batch = unique.slice(index, index + DELETE_BATCH_SIZE);
      const { data, error } = await supabase
        .from('app_records')
        .delete()
        .eq('collection_name', name)
        .in('record_id', batch)
        .select('record_id');
      if (error) throw error;
      for (const row of data ?? []) removed.push(String((row as { record_id: string }).record_id));
    }
    return removed;
  }

  async clearCollection(name: CollectionName): Promise<void> {
    if (name === 'users') {
      const { error } = await supabase.from('profiles').delete().neq('id', '');
      if (error) throw error;
      return;
    }
    const { error } = await supabase.from('app_records').delete().eq('collection_name', name);
    if (error) throw error;
  }

  private async writeRecord<K extends CollectionName>(
    name: K,
    id: string,
    value: CollectionMap[K],
  ): Promise<void> {
    const uid = await this.currentUid();
    const { data: existing, error: readError } = await supabase
      .from('app_records')
      .select('owner_uid, entrance_id')
      .eq('collection_name', name)
      .eq('record_id', id)
      .maybeSingle();
    if (readError) throw readError;

    const record = value as unknown as Record<string, unknown>;
    const entranceId = typeof record.entranceId === 'string'
      ? record.entranceId
      : (existing?.entrance_id ?? null);

    const { error } = await supabase.from('app_records').upsert(
      {
        collection_name: name,
        record_id: id,
        owner_uid: existing?.owner_uid ?? uid,
        entrance_id: entranceId,
        payload: record,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'collection_name,record_id' },
    );
    if (error) throw error;
  }

  private async currentUid(): Promise<string> {
    const { data, error } = await supabase.auth.getUser();
    if (error) throw error;
    if (!data.user) throw new Error('You must be signed in to access this data.');
    return data.user.id;
  }

  idField(name: CollectionName): string {
    return ID_FIELD[name];
  }
}

function normalizeRole(value: string | null | undefined): Role {
  const key = String(value ?? '').trim().toLowerCase();
  if (key === 'owner') return 'owner';
  // Family is the UI label for the parent scope; accept either spelling if a
  // row was written outside this app.
  if (key === 'parent' || key === 'family') return 'parent';
  if (key === 'guest') return 'guest';
  if (key === 'tenant') return 'tenant';
  return 'tenant';
}

function mapProfile(row: ProfileRow): AppUser {
  const role = normalizeRole(row.role);
  return {
    uid: row.id,
    email: row.email ?? '',
    displayName: row.display_name || row.full_name || '',
    role,
    entranceIds: Array.isArray(row.entrance_ids) ? row.entrance_ids : [],
    cameraIds: Array.isArray(row.camera_ids) ? row.camera_ids : [],
    extraPermissions: Array.isArray(row.extra_permissions)
      ? (row.extra_permissions as AppUser['extraPermissions'])
      : [],
    remoteUnlockEnabled: row.remote_unlock_enabled ?? false,
    status: row.status === 'active' ? 'active' : 'disabled',
    tenantId: row.tenant_id ?? undefined,
    phone: row.phone ?? undefined,
    createdAt: row.created_at ?? '',
    isDemo: row.is_demo ?? false,
  };
}

function profileToRow(user: AppUser): Record<string, unknown> {
  return {
    id: user.uid,
    email: user.email,
    display_name: user.displayName,
    full_name: user.displayName,
    phone: user.phone ?? null,
    role: user.role,
    status: user.status,
    entrance_ids: user.entranceIds,
    camera_ids: user.cameraIds,
    extra_permissions: user.extraPermissions,
    remote_unlock_enabled: user.remoteUnlockEnabled,
    tenant_id: user.tenantId ?? null,
    is_demo: user.isDemo,
  };
}

function profilePatchToRow(patch: Partial<AppUser>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (patch.email !== undefined) row.email = patch.email;
  if (patch.displayName !== undefined) {
    row.display_name = patch.displayName;
    row.full_name = patch.displayName;
  }
  if (patch.phone !== undefined) row.phone = patch.phone;
  if (patch.role !== undefined) row.role = patch.role;
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.entranceIds !== undefined) row.entrance_ids = patch.entranceIds;
  if (patch.cameraIds !== undefined) row.camera_ids = patch.cameraIds;
  if (patch.extraPermissions !== undefined) row.extra_permissions = patch.extraPermissions;
  if (patch.remoteUnlockEnabled !== undefined) row.remote_unlock_enabled = patch.remoteUnlockEnabled;
  if (patch.tenantId !== undefined) row.tenant_id = patch.tenantId;
  if (patch.isDemo !== undefined) row.is_demo = patch.isDemo;
  return row;
}
