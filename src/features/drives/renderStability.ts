/**
 * A small hook that keeps props stable so memoized children (the Leaflet map above all) skip renders that would change
 * nothing on screen (WORKSTREAM D). It uses React's "store information from previous renders" pattern: a set-state
 * during render, which React applies before committing.
 */
import { useState } from 'react';

/** The previous array while it holds the same items in the same order (a re-sort that changes nothing, a new copy). */
export function useSameItems<T>(items: T[]): T[] {
  const [kept, setKept] = useState(items);
  const same = kept === items || (kept.length === items.length && kept.every((x, i) => x === items[i]));
  if (!same) setKept(items);
  return same ? kept : items;
}
