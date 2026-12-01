import { useEffect, useRef, useState } from 'react';

/**
 * Safe service-worker update handling: the new worker waits until the user
 * explicitly reloads, so an update never swaps assets mid-session.
 */
export function useServiceWorkerUpdate(): {
  waiting: boolean;
  applyUpdate: () => void;
} {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const reloading = useRef(false);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

    let cancelled = false;
    const handleControllerChange = () => {
      if (reloading.current) window.location.reload();
    };
    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);

    navigator.serviceWorker.ready
      .then((registration) => {
        if (cancelled) return;
        if (registration.waiting) setWaiting(registration.waiting);
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              setWaiting(installing);
            }
          });
        });
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
    };
  }, []);

  const applyUpdate = () => {
    if (!waiting) {
      window.location.reload();
      return;
    }
    reloading.current = true;
    waiting.postMessage({ type: 'SKIP_WAITING' });
  };

  return { waiting: Boolean(waiting), applyUpdate };
}
