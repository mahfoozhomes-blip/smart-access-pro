import type { CollectionMap, CollectionName } from '../lib/types';
import { DEMO_STORAGE_KEY, createDemoDatabase, type DemoDatabase } from '../data/demoSeed';
import { ID_FIELD, type Repository } from './repository';

type Row = Record<string, unknown>;
type DbShape = Record<CollectionName, Row[]>;

const MAX_EVENTS = 800;

export class DemoRepository implements Repository {
  readonly mode = 'demo' as const;
  private db: DbShape;

  constructor() {
    this.db = DemoRepository.load();
  }

  private static load(): DbShape {
    const empty = createDemoDatabase() as unknown as DbShape;
    try {
      const raw = localStorage.getItem(DEMO_STORAGE_KEY);
      if (!raw) return empty;
      const parsed = JSON.parse(raw) as DbShape;
      // Guard against partial/old schemas.
      for (const name of Object.keys(empty) as CollectionName[]) {
        if (!Array.isArray(parsed[name])) return empty;
      }
      return parsed;
    } catch {
      return empty;
    }
  }

  private persist(): void {
    try {
      localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(this.db));
    } catch {
      // Demo persistence is best-effort (private mode / quota).
    }
  }

  private rows(name: CollectionName): Row[] {
    return this.db[name];
  }

  async getAll<K extends CollectionName>(name: K): Promise<CollectionMap[K][]> {
    return this.rows(name).map((row) => ({ ...row })) as unknown as CollectionMap[K][];
  }

  async get<K extends CollectionName>(name: K, id: string): Promise<CollectionMap[K] | null> {
    const field = ID_FIELD[name];
    const row = this.rows(name).find((r) => r[field] === id);
    return row ? ({ ...row } as unknown as CollectionMap[K]) : null;
  }

  async set<K extends CollectionName>(name: K, id: string, doc: CollectionMap[K]): Promise<void> {
    const field = ID_FIELD[name];
    const rows = this.rows(name);
    const index = rows.findIndex((r) => r[field] === id);
    const value = { ...(doc as unknown as Row) };
    if (index >= 0) rows[index] = value;
    else rows.push(value);
    if (name === 'accessEvents' && rows.length > MAX_EVENTS) {
      rows.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
      rows.length = MAX_EVENTS;
    }
    this.persist();
  }

  async update<K extends CollectionName>(
    name: K,
    id: string,
    patch: Partial<CollectionMap[K]>,
  ): Promise<void> {
    const field = ID_FIELD[name];
    const rows = this.rows(name);
    const index = rows.findIndex((r) => r[field] === id);
    if (index < 0) throw new Error(`${name}/${id} not found`);
    rows[index] = { ...rows[index], ...(patch as unknown as Row) };
    this.persist();
  }

  async remove(name: CollectionName, id: string): Promise<void> {
    const field = ID_FIELD[name];
    if (name === 'rfidCards' || name === 'fingerprintRecords' || name === 'proximityCredentials') {
      const target = this.rows(name).find((r) => r[field] === id);
      const targetPayload = (target ?? {}) as Record<string, unknown>;
      const removeIds = new Set<string>([id]);
      for (const row of this.rows(name)) {
        if (name === 'rfidCards') {
          if (String(row.uid ?? '') === String(targetPayload.uid ?? '')) removeIds.add(String(row[field]));
        } else if (name === 'fingerprintRecords') {
          if (Number(row.sensorTemplateId) === Number(targetPayload.sensorTemplateId)) removeIds.add(String(row[field]));
        } else {
          if (String(row.bleAddress ?? '') === String(targetPayload.bleAddress ?? '')) removeIds.add(String(row[field]));
        }
      }
      this.db[name] = this.rows(name).filter((r) => !removeIds.has(String(r[field])));
      this.persist();
      return;
    }
    this.db[name] = this.rows(name).filter((r) => r[field] !== id);
    this.persist();
  }

  async removeMany(name: CollectionName, ids: string[]): Promise<string[]> {
    const field = ID_FIELD[name];
    const wanted = new Set(ids);
    const before = this.rows(name);
    const removed = before.filter((row) => wanted.has(String(row[field]))).map((row) => String(row[field]));
    this.db[name] = before.filter((row) => !wanted.has(String(row[field])));
    this.persist();
    return removed;
  }

  async clearCollection(name: CollectionName): Promise<void> {
    this.db[name] = [];
    this.persist();
  }

  async resetDemo(): Promise<void> {
    this.db = createDemoDatabase() as unknown as DbShape;
    this.persist();
  }
}
