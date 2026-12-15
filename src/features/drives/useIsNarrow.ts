/** True on phone-sized screens, where Spirited drives switches between a list view and a map view (WORKSTREAM D). */
import { useSyncExternalStore } from 'react';

/** Keep in step with the `max-width: 860px` blocks in drives.css. */
export const NARROW_QUERY = '(max-width: 860px)';

const query = (): MediaQueryList | undefined =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : undefined;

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
