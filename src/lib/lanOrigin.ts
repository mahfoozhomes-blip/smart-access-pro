import { useEffect, useState } from 'react';
import { appOrigin } from './env';

/**
 * Origin used for generated Share Key links.
 *
 * A link copied on the development machine must still open on a phone on the
 * same Wi-Fi, so `localhost` is never used when a LAN address is available.
 * The resolution order is:
 *   1. an explicitly configured origin (VITE_APP_ORIGIN),
 *   2. the origin the app was actually opened with, when it is not localhost,
 *   3. the dev server's detected LAN IPv4 address (via /__lan-origin),
 *   4. the current window origin as a last resort.
 */
export function useShareOrigin(): string {
  const [origin, setOrigin] = useState<string>(
    appOrigin || (typeof window !== 'undefined' ? window.location.origin : ''),
  );

  useEffect(() => {
    if (appOrigin) {
      setOrigin(appOrigin);
      return;
    }
    if (typeof window === 'undefined') return;

    const host = window.location.hostname;
    if (host && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      setOrigin(window.location.origin);
      return;
    }

    let cancelled = false;
    fetch('/__lan-origin')
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { origin?: string } | null) => {
        if (!cancelled && data?.origin) setOrigin(data.origin);
      })
      .catch(() => {
        // Keep the current origin; the dev endpoint is unavailable in production.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return origin;
}