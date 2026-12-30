/** What Back closes before it leaves the screen: an open menu, a dialog, or a page inside a card. The latest first. */
import { useEffect, useRef } from 'react';

/** (Back takes one off the list itself, so that another Back right after it closes the next.) */
export const layers: Array<() => void> = [];
let opened: (() => void) | undefined;

/** Tells when something opens. Returns how to stop. */
export function onLayer(fn: () => void): () => void {
  opened = fn;
  return () => void (opened = undefined);
}

export function useBackCloses(open: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const layer = () => latest.current();
    layers.push(layer);
    opened?.();
    return () => {
      const i = layers.indexOf(layer);
      if (i >= 0) layers.splice(i, 1);
    };
  }, [open]);
}
