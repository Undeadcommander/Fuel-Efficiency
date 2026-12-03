/** Map environment hooks: which tile provider to use and whether the UI is dark (WORKSTREAM B). */
import { useEffect, useState } from 'react';
import { api } from '../../api/client';

export interface MapProviders {
  status: 'loading' | 'ready';
  /** True when the server has a TomTom key: TomTom basemap + live traffic tiles via /api/tiles. */
  tomtom: boolean;
}

let healthPromise: Promise<boolean> | undefined;

function loadTomTomConfigured(): Promise<boolean> {
  healthPromise ??= api.health().then(
    (h) => h.tomtomConfigured,
    () => {
      healthPromise = undefined; // retry next mount
      return false;
    },
  );
  return healthPromise;
}

export function useMapProviders(): MapProviders {
  const [state, setState] = useState<MapProviders>({ status: 'loading', tomtom: false });
  useEffect(() => {
    let alive = true;
    void loadTomTomConfigured().then((tomtom) => alive && setState({ status: 'ready', tomtom }));
    return () => {
      alive = false;
    };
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

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}
