/**
 * A new plan opens on the first route to arrive, which need not be the best. For a moment after that it moves to a better
 * one by itself, once, unless the user does anything first. After that the better route is only offered (BetterRoute.tsx).
 */
import { useEffect, useState } from 'react';
import type { RouteCandidate } from '../../shared/types';
import { useAppStore } from '../../state/store';

/** The other routes with their stop signs and lights mostly follow within 2 s. Later, the user is reading the plan. */
export const SETTLE_MS = 3000;

const isUnsettled = () => Boolean(useAppStore.getState().routes.unsettled);

/** `better`: a route worth moving to, once it can be compared. */
export function useSettleRoute(
  better: RouteCandidate | undefined,
  swapRoute: (id: string, after: (id: string) => void, stillWanted: () => boolean) => void,
): { unsettled: boolean; movedTo?: { id: string; label: string } } {
  const unsettled = useAppStore((s) => Boolean(s.routes.unsettled));
  const [movedTo, setMovedTo] = useState<{ id: string; label: string }>();

  useEffect(() => {
    if (!unsettled) return;
    setMovedTo(undefined);
    const settle = () => useAppStore.getState().settleRoute();
    const timer = window.setTimeout(settle, SETTLE_MS);
    const touched = ['pointerdown', 'wheel', 'keydown'] as const;
    for (const type of touched) window.addEventListener(type, settle, { capture: true, passive: true });
    return () => {
      window.clearTimeout(timer);
      for (const type of touched) window.removeEventListener(type, settle, { capture: true });
    };
  }, [unsettled]);

  const id = better?.id;
  const label = better?.label;
  useEffect(() => {
    if (unsettled && id && label) swapRoute(id, (shown) => setMovedTo({ id: shown, label }), isUnsettled);
  }, [unsettled, id, label, swapRoute]);

  return { unsettled, movedTo };
}
