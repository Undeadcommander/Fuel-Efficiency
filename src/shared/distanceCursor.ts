/**
 * The point along a route the user is looking at, shared between the profile chart and the map. A tiny store rather
 * than React state: it moves with the pointer, and must not re-render the screen (or the map's markers) on each frame.
 */
export interface DistanceCursor {
  get: () => number | undefined;
  set: (distanceM: number | undefined) => void;
  subscribe: (onChange: () => void) => () => void;
}

export function createDistanceCursor(): DistanceCursor {
  let at: number | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => at,
    set: (next) => {
      if (next === at) return;
      at = next;
      for (const l of [...listeners]) l();
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}
