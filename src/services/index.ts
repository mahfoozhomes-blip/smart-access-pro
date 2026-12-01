import { isDemoMode } from '../lib/env';
import { DemoRepository } from './demoRepository';
import type { Repository } from './repository';

let instance: Repository | null = null;

/** Creates the demo or Supabase repository. */
export async function getRepository(): Promise<Repository> {
  if (instance) return instance;

  if (isDemoMode) {
    instance = new DemoRepository();
    return instance;
  }

  const { SupabaseRepository } = await import('./supabaseRepository');
  instance = new SupabaseRepository();
  return instance;
}

export function resetRepositoryForTests(): void {
  instance = null;
}
