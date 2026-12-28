/** Map environment hooks: which tile provider to use and whether the UI is dark (WORKSTREAM B). */
import { useEffect, useState } from 'react';
import { getHealth } from '../../api/client';

export interface MapProviders {
  status: 'loading' | 'ready';
  /** True when the server has a TomTom key: TomTom basemap + live traffic tiles via /api/tiles. */
  tomtom: boolean;
}

/**
 * The resolved `tomtomConfigured` flag, once /api/health has answered successfully. A later map mount starts
 * `ready` from this, so it never loads (then throws away) a fallback basemap while it waits. A failed check is
 * not cached: it falls back to no TomTom and the next mount asks again.
 */
let resolvedTomTom: boolean | undefined;

/** Test hook: forget the cached health result. */
export function resetMapProvidersCache(): void {
  resolvedTomTom = undefined;
}

/** Shares the app's single /api/health request (see getHealth); a failed check falls back to no TomTom and retries next mount. */
function loadTomTomConfigured(): Promise<boolean> {
  return getHealth().then(
    (h) => {
      resolvedTomTom = h.tomtomConfigured;
      return h.tomtomConfigured;
    },
    () => false,
  );
}

export function useMapProviders(): MapProviders {
  const [state, setState] = useState<MapProviders>(() =>
    resolvedTomTom === undefined ? { status: 'loading', tomtom: false } : { status: 'ready', tomtom: resolvedTomTom },
  );
  useEffect(() => {
    if (state.status === 'ready') return; // health already resolved: settled synchronously on mount
    let alive = true;
    void loadTomTomConfigured().then((tomtom) => alive && setState({ status: 'ready', tomtom }));
    return () => {
      alive = false;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Mount-only: fetch /api/health once if not already resolved synchronously.
  }, []);
  return state;
}

/** Dark when data-theme="dark", or when the OS prefers dark and data-theme isn't "light". */
export function isDarkNow(): boolean {
  if (typeof document === 'undefined') return false;
  const theme = document.documentElement.dataset.theme;
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false;
}

export function useIsDark(): boolean {
  const [dark, setDark] = useState(isDarkNow);
  useEffect(() => {
    const update = () => setDark(isDarkNow());
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : undefined;
    mq?.addEventListener?.('change', update);
    const obs = typeof MutationObserver !== 'undefined' ? new MutationObserver(update) : undefined;
    obs?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      mq?.removeEventListener?.('change', update);
      obs?.disconnect();
    };
  }, []);
  return dark;
}

/** Also right after a reload, under the picture of the last screen (lastScreen.ts): the sooner all is in place, the better. */
export const prefersReducedMotion = (): boolean =>
  reducedMotionSetting() || (typeof document !== 'undefined' && document.documentElement.classList.contains('last-screen'));

export function reducedMotionSetting(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}
