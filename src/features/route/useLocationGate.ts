/**
 * Location gate (WORKSTREAM B): checks whether the user is in the US.
 * Runs automatically only when geolocation permission was already granted;
 * otherwise waits for the "Use my location" button. Result goes to the store
 * via setLocation.
 */
import { useCallback, useEffect } from 'react';
import { isInUnitedStates } from '../../shared/usBoundary';
import type { LatLng } from '../../shared/types';
import { useAppStore } from '../../state/store';

export function useLocationGate(opts: { onAutoLocated?: (p: LatLng) => void } = {}) {
  const location = useAppStore((s) => s.location);
  const setLocation = useAppStore((s) => s.setLocation);

  const locate = useCallback(
    (): Promise<LatLng | undefined> =>
      new Promise((resolve) => {
        if (typeof navigator === 'undefined' || !navigator.geolocation) {
          setLocation({ status: 'unavailable' });
          resolve(undefined);
          return;
        }
        setLocation({ ...useAppStore.getState().location, status: 'locating' });
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
            setLocation({ status: isInUnitedStates(p) ? 'in-us' : 'outside-us', position: p });
            resolve(p);
          },
          (err) => {
            setLocation({ status: err.code === 1 ? 'denied' : 'unavailable' });
            resolve(undefined);
          },
          { enableHighAccuracy: false, timeout: 12_000, maximumAge: 5 * 60_000 },
        );
      }),
    [setLocation],
  );

  useEffect(() => {
    if (useAppStore.getState().location.status !== 'unknown') return;
    const perms = typeof navigator !== 'undefined' ? navigator.permissions : undefined;
    if (!perms?.query) return;
    let alive = true;
    perms.query({ name: 'geolocation' as PermissionName }).then(
      (r) => {
        if (!alive) return;
        if (r.state === 'granted') {
          void locate().then((p) => {
            if (alive && p) opts.onAutoLocated?.(p);
          });
        } else if (r.state === 'denied') setLocation({ status: 'denied' });
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
    // Mount-only: one automatic check per visit.
  }, []);

  return { location, locate };
}
