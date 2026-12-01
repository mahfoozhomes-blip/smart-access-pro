/** Runtime configuration. Only publishable client configuration belongs here. */

function read(key: string): string {
  const value = (import.meta.env as Record<string, unknown>)[key];
  return typeof value === 'string' ? value.trim() : '';
}

export const supabaseUrl = read('VITE_SUPABASE_URL');
export const supabasePublishableKey = read('VITE_SUPABASE_PUBLISHABLE_KEY');

export const apiBaseUrl = read('VITE_API_BASE_URL').replace(/\/+$/, '');
export const streamGatewayUrl = read('VITE_STREAM_GATEWAY_URL').replace(/\/+$/, '');
export const intercomEnabled = read('VITE_INTERCOM_ENABLED') === 'true';
export const demoModeForced = read('VITE_DEMO_MODE') === 'true';

export const appOrigin =
  read('VITE_APP_ORIGIN') ||
  (typeof window !== 'undefined' ? window.location.origin : '');

export function hasSupabaseConfig(): boolean {
  return Boolean(supabaseUrl && supabasePublishableKey);
}

export const isDemoMode = demoModeForced || !hasSupabaseConfig();

