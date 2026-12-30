/** What Back closes before it leaves the screen: an open menu, a dialog, or a page inside a card. The latest first. */
import { useEffect, useRef } from 'react';

export const layers: Array<() => void> = [];

export function useBackCloses(open: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const layer = () => latest.current();
    layers.push(layer);
    return () => void layers.splice(layers.indexOf(layer), 1);
  }, [open]);
}
