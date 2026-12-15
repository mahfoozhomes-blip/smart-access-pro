import type { CollectionMap, CollectionName } from '../lib/types';

export type RepoMode = 'demo' | 'supabase';

export interface Repository {
  readonly mode: RepoMode;
  getAll<K extends CollectionName>(name: K): Promise<CollectionMap[K][]>;
  get<K extends CollectionName>(name: K, id: string): Promise<CollectionMap[K] | null>;
  set<K extends CollectionName>(name: K, id: string, doc: CollectionMap[K]): Promise<void>;
  update<K extends CollectionName>(name: K, id: string, patch: Partial<CollectionMap[K]>): Promise<void>;
  remove(name: CollectionName, id: string): Promise<void>;
  /** Deletes several records in one round trip and returns the IDs actually removed. */
  removeMany(name: CollectionName, ids: string[]): Promise<string[]>;
  /** Removes every record in a collection (used for "clear all" so duplicates cannot survive). */
  clearCollection(name: CollectionName): Promise<void>;
  getCurrentProfileStatus?(): Promise<'pending' | 'active' | 'disabled' | null>;
  resetDemo?(): Promise<void>;
}

export const ID_FIELD: Record<CollectionName, string> = {
  users: 'uid',
  devices: 'deviceId',
  entrances: 'entranceId',
  floors: 'floorId',
  tenants: 'tenantId',
  rfidCards: 'cardId',
  fingerprintRecords: 'recordId',
  proximityCredentials: 'proximityId',
  accessEvents: 'eventId',
  unlockCommands: 'commandId',
  cameras: 'cameraId',
  invitations: 'invitationId',
};

export const COLLECTION_NAMES: CollectionName[] = [
  'users',
  'devices',
  'entrances',
  'floors',
  'tenants',
  'rfidCards',
  'fingerprintRecords',
  'proximityCredentials',
  'accessEvents',
  'unlockCommands',
  'cameras',
  'invitations',
];
