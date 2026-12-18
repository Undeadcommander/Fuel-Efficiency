/**
 * Location gate (WORKSTREAM B): checks whether the user is in the US.
 *
 * Speed optimizations:
 * - `prewarmLocation()` starts silently on app mount when permission is already granted
 *   so the fix is ready before the user reaches the Route or Spirited drives step.
 * - Module + sessionStorage cache (5 min TTL) makes repeat clicks, tab switches, and
 *   reloads instant (0 ms), with a silent background refresh when a cached fix is > 60 s old.
 * - Concurrent requests share one in-flight OS geolocation lookup (`inflightLocate`).
 * - Uses `watchPosition` + immediate `clearWatch` on the first fix (falling back to
 *   `getCurrentPosition` when absent) so browsers return the first Wi-Fi/coarse fix
 *   instead of stalling 3-8 s for high-confidence convergence.
 */
import { useCallback, useEffect } from 'react';
import { whenOnlineWithin } from '../../lazyImport';
import type { LatLng } from '../../shared/types';
import { useAppStore } from '../../state/store';

let usBoundaryPromise: Promise<(p: LatLng) => boolean> | undefined;
function loadIsInUs(): Promise<(p: LatLng) => boolean> {
  return (usBoundaryPromise ??= import('../../shared/usBoundary').then(
    (m) => m.isInUnitedStates,
    (err) => {
      usBoundaryPromise = undefined;
      throw err;
    },
  ));
}

/** How long a location check waits for a connection before the first US-boundary import (see safeIsInUs). */
const US_CHECK_CONNECTION_WAIT_MS = 3000;

async function safeIsInUs(p: LatLng): Promise<boolean | undefined> {
  try {
    // A failed import would stay failed until a reload (see lazyImport.ts), so the first one waits briefly for a
    // connection. Someone is waiting on this check: without one it answers "unknown" instead of hanging.
    if (!usBoundaryPromise && !(await whenOnlineWithin(US_CHECK_CONNECTION_WAIT_MS))) return undefined;
    return (await loadIsInUs())(p);
  } catch {
    return undefined;
  }
}

const SESSION_KEY = 'throttle-coach:last-loc:v1';
const CACHE_TTL_MS = 5 * 60_000;
const SOFT_REFRESH_MS = 60_000;
const OS_MAX_AGE_MS = 10 * 60_000;
const GRANTED_TIMEOUT_MS = 6_000;
const PROMPT_TIMEOUT_MS = 10_000;

interface CachedFix {
  position: LatLng;
  at: number;
}

let lastFix: CachedFix | undefined;
let inflightLocate: Promise<LatLng | undefined> | undefined;
let inflightSilent = false;
let cachedPermission: PermissionState | undefined;

/** Test hook: clears cached and in-flight geolocation state between isolated tests. */
export function resetLocationCache(): void {
  lastFix = undefined;
  inflightLocate = undefined;
  inflightSilent = false;
  cachedPermission = undefined;
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Ignore storage unavailability (SSR / private mode).
  }
}

function readSessionFix(): CachedFix | undefined {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<CachedFix> | null;
    const p = parsed?.position;
    if (
      !parsed ||
      typeof parsed.at !== 'number' ||
      !p ||
      typeof p.lat !== 'number' ||
      typeof p.lng !== 'number' ||
      !Number.isFinite(p.lat) ||
      !Number.isFinite(p.lng)
    ) {
      return undefined;
    }
    if (Date.now() - parsed.at > CACHE_TTL_MS) {
      sessionStorage.removeItem(SESSION_KEY);
      return undefined;
    }
    return { position: { lat: p.lat, lng: p.lng }, at: parsed.at };
  } catch {
    return undefined;
  }
}

function saveFix(position: LatLng): void {
  const fix: CachedFix = { position, at: Date.now() };
  lastFix = fix;
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(fix));
  } catch {
    // Best-effort persistence.
  }
}

function clearSavedFix(): void {
  lastFix = undefined;
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Ignore.
  }
}

function freshMemoryFix(): CachedFix | undefined {
  if (!lastFix) return undefined;
  if (Date.now() - lastFix.at > CACHE_TTL_MS) {
    lastFix = undefined;
    return undefined;
  }
  return lastFix;
}

async function queryPermissionState(): Promise<PermissionState | undefined> {
  const perms = typeof navigator !== 'undefined' ? navigator.permissions : undefined;
  if (!perms?.query) return undefined;
  try {
    const r = await perms.query({ name: 'geolocation' as PermissionName });
    cachedPermission = r.state;
    return r.state;
  } catch {
    return undefined;
  }
}

function requestOsPosition(timeoutMs: number): Promise<{ ok: true; position: LatLng } | { ok: false; denied: boolean }> {
  return new Promise((resolve) => {
    const geo = typeof navigator !== 'undefined' ? navigator.geolocation : undefined;
    if (!geo) {
      resolve({ ok: false, denied: false });
      return;
    }
    let settled = false;
    let watchId: number | undefined;
    const finish = (res: { ok: true; position: LatLng } | { ok: false; denied: boolean }) => {
      if (settled) return;
      settled = true;
      if (watchId !== undefined && typeof geo.clearWatch === 'function') {
        try {
          geo.clearWatch(watchId);
        } catch {
          // Ignore cleanup errors.
        }
      }
      resolve(res);
    };
    const onSuccess = (pos: GeolocationPosition) => {
      finish({ ok: true, position: { lat: pos.coords.latitude, lng: pos.coords.longitude } });
    };
    const onError = (err: GeolocationPositionError) => {
      finish({ ok: false, denied: err?.code === 1 });
    };
    const options: PositionOptions = {
      enableHighAccuracy: false,
      timeout: timeoutMs,
      maximumAge: OS_MAX_AGE_MS,
    };

    // Prefer watchPosition + immediate clearWatch when available: browsers emit the first
    // coarse/cached Wi-Fi fix much sooner than getCurrentPosition waits to converge.
    if (typeof geo.watchPosition === 'function' && typeof geo.clearWatch === 'function') {
      try {
        watchId = geo.watchPosition(onSuccess, onError, options);
        if (settled) {
          try {
            geo.clearWatch(watchId);
          } catch {
            // Ignore cleanup errors.
          }
        }
        return;
      } catch {
        // Fall through to getCurrentPosition if watchPosition is unavailable/restricted.
      }
    }
    geo.getCurrentPosition(onSuccess, onError, options);
  });
}

function fetchPosition(opts: { silent?: boolean; permissionGranted?: boolean } = {}): Promise<LatLng | undefined> {
  const { setLocation } = useAppStore.getState();
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    if (!opts.silent) setLocation({ status: 'unavailable' });
    return Promise.resolve(undefined);
  }

  // Coalesce concurrent requests so auto-locate and manual clicks share one OS geolocation call.
  if (inflightLocate) {
    if (!opts.silent && inflightSilent) {
      inflightSilent = false;
      setLocation({ ...useAppStore.getState().location, status: 'locating' });
    }
    return inflightLocate;
  }

  inflightSilent = Boolean(opts.silent);
  if (!opts.silent) {
    setLocation({ ...useAppStore.getState().location, status: 'locating' });
  }

  const timeoutMs = opts.permissionGranted ? GRANTED_TIMEOUT_MS : PROMPT_TIMEOUT_MS;
  const run = requestOsPosition(timeoutMs).then(async (res) => {
    const wasSilent = inflightSilent;
    try {
      if (res.ok) {
        cachedPermission = 'granted';
        saveFix(res.position);
        const inUs = await safeIsInUs(res.position);
        if (inUs !== undefined) {
          useAppStore.getState().setLocation({
            status: inUs ? 'in-us' : 'outside-us',
            position: res.position,
          });
          return res.position;
        }
        if (!wasSilent) useAppStore.getState().setLocation({ status: 'unavailable' });
        return undefined;
      }
      if (res.denied) {
        cachedPermission = 'denied';
        clearSavedFix();
        useAppStore.getState().setLocation({ status: 'denied' });
      } else if (!wasSilent) {
        // Keep any previously known fix usable if a refresh failed; otherwise mark unavailable.
        const prev = useAppStore.getState().location;
        // (The status is already 'locating' here, so restore it from the position instead of reading it.)
        if (prev.position) {
          const inUs = await safeIsInUs(prev.position);
          if (inUs !== undefined) {
            useAppStore.getState().setLocation({
              status: inUs ? 'in-us' : 'outside-us',
              position: prev.position,
            });
            return undefined;
          }
        }
        useAppStore.getState().setLocation({ status: 'unavailable' });
      }
      return undefined;
    } finally {
      if (inflightLocate === run) {
        inflightLocate = undefined;
        inflightSilent = false;
      }
    }
  });

  inflightLocate = run;
  return run;
}

/**
 * Quietly warms geolocation on app startup if permission was already granted.
 * Never triggers a browser permission prompt or shows a loading spinner.
 */
export function prewarmLocation(): void {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return;
  void queryPermissionState().then(async (state) => {
    if (state === 'denied') {
      clearSavedFix();
      if (useAppStore.getState().location.status === 'unknown') {
        useAppStore.getState().setLocation({ status: 'denied' });
      }
      return;
    }
    if (state !== 'granted') return;

    const cached = freshMemoryFix() ?? readSessionFix();
    if (cached) {
      lastFix = cached;
      if (useAppStore.getState().location.status === 'unknown') {
        const inUs = await safeIsInUs(cached.position);
        // Re-check after await so a newer denied/locating/fresh fix is never overwritten.
        if (inUs !== undefined && useAppStore.getState().location.status === 'unknown') {
          useAppStore.getState().setLocation({
            status: inUs ? 'in-us' : 'outside-us',
            position: cached.position,
          });
        }
      }
      if (Date.now() - cached.at <= SOFT_REFRESH_MS) return;
    }
    void fetchPosition({ silent: true, permissionGranted: true });
  });
}

export function useLocationGate(opts: { onAutoLocated?: (p: LatLng) => void } = {}) {
  const location = useAppStore((s) => s.location);
  const setLocation = useAppStore((s) => s.setLocation);

  const locate = useCallback((): Promise<LatLng | undefined> => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setLocation({ status: 'unavailable' });
      return Promise.resolve(undefined);
    }

    // Fast path: return a fresh cached fix in 0 ms (and silently refresh if > 60 s old).
    let cached = freshMemoryFix();
    if (!cached) {
      if (inflightLocate) return fetchPosition({ silent: false });
      const storeLoc = useAppStore.getState().location;
      if (cachedPermission === 'granted' || storeLoc.status === 'in-us' || storeLoc.status === 'outside-us') {
        cached = readSessionFix();
        if (cached) lastFix = cached;
      }
      if (!cached) {
        // Call OS geolocation synchronously inside the click handler (preserves Safari/iOS user gesture).
        return fetchPosition({ silent: false, permissionGranted: cachedPermission === 'granted' });
      }
    }

    const pos = cached.position;
    return safeIsInUs(pos).then((inUs) => {
      if (inUs === undefined) {
        setLocation({ status: 'unavailable' });
        return undefined;
      }
      setLocation({ status: inUs ? 'in-us' : 'outside-us', position: pos });
      if (Date.now() - cached.at > SOFT_REFRESH_MS) {
        void fetchPosition({ silent: true, permissionGranted: true });
      }
      return pos;
    });
  }, [setLocation]);

  useEffect(() => {
    const cur = useAppStore.getState().location;
    // If App-level prewarm already resolved a fresh fix, apply it immediately on mount (0 ms).
    const warm = freshMemoryFix();
    if (warm && (cur.status === 'in-us' || cur.status === 'outside-us')) {
      opts.onAutoLocated?.(warm.position);
      return;
    }
    if (cur.status !== 'unknown') return;

    let alive = true;
    void queryPermissionState().then(async (state) => {
      if (!alive) return;
      if (state === 'granted') {
        const cached = freshMemoryFix() ?? readSessionFix();
        if (cached) {
          lastFix = cached;
          const inUs = await safeIsInUs(cached.position);
          if (!alive || inUs === undefined || useAppStore.getState().location.status !== 'unknown') return;
          setLocation({
            status: inUs ? 'in-us' : 'outside-us',
            position: cached.position,
          });
          opts.onAutoLocated?.(cached.position);
          if (Date.now() - cached.at > SOFT_REFRESH_MS) {
            void fetchPosition({ silent: true, permissionGranted: true });
          }
          return;
        }
        void fetchPosition({ silent: false, permissionGranted: true }).then((p) => {
          if (alive && p) opts.onAutoLocated?.(p);
        });
      } else if (state === 'denied') {
        clearSavedFix();
        setLocation({ status: 'denied' });
      }
    });
    return () => {
      alive = false;
    };
    // Mount-only: one automatic check per visit.
  }, []);

  return { location, locate };
}
