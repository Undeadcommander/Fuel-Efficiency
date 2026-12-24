/** True on phone-sized screens, where the panel is a sheet over the map (src/shell/Sheet.tsx) and the top bar folds up. */
import { useSyncExternalStore } from 'react';

/** Also a big phone on its side. Keep in step with the `max-width: 860px` blocks in the CSS. */
export const NARROW_QUERY = '(max-width: 860px), (max-width: 1000px) and (max-height: 500px)';

// useSyncExternalStore reads the snapshot on every render, so reuse one MediaQueryList instead of building a new
// one each time. Keyed by the matchMedia function so a stubbed matchMedia (tests) gets a fresh list.
let cached: { matchMedia: Window['matchMedia']; list: MediaQueryList } | undefined;

function query(): MediaQueryList | undefined {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
  if (cached?.matchMedia !== window.matchMedia) cached = { matchMedia: window.matchMedia, list: window.matchMedia(NARROW_QUERY) };
  return cached.list;
}

function subscribe(onChange: () => void): () => void {
  const mq = query();
  if (!mq) return () => undefined;
  mq.addEventListener?.('change', onChange);
  return () => mq.removeEventListener?.('change', onChange);
}

/** Without matchMedia (tests, old browsers) the desktop layout is assumed. */
export function useIsNarrow(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? false,
    () => false,
  );
}
