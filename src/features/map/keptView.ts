/**
 * Where the user had moved the map, for a reload: the map then starts there. (lastScreen.ts moves it there too, but only
 * once everything is up, and not if the user does something first, the tiles are slow or the window has another size.)
 * This tab only (session storage), for an hour. public/opening-map/skip.js reads it too.
 */
import { onLeave, useAppStore } from '../../state/store';
import { shownMap, type MapView } from './mapDrawn';

export const KEPT_VIEW_KEY = 'throttle-coach.map-view.v1';
const MAX_AGE_MS = 3_600_000;

type KeptView = MapView & { at: number; step: string };

export function keepView(): void {
  const view = shownMap.current?.view();
  if (!view) return; // left again before the map was there: what was kept still holds
  try {
    window.sessionStorage.removeItem(KEPT_VIEW_KEY);
    if (!view.moved) return;
    const kept: KeptView = { ...view, at: Date.now(), step: useAppStore.getState().step };
    window.sessionStorage.setItem(KEPT_VIEW_KEY, JSON.stringify(kept));
  } catch {
    // Storage blocked or full: the map starts as usual.
  }
}

function read(): MapView | undefined {
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(KEPT_VIEW_KEY) ?? 'null') as KeptView | null;
    if (!kept || kept.step !== useAppStore.getState().step) return undefined;
    const age = Date.now() - kept.at;
    if (!(age >= 0 && age < MAX_AGE_MS)) return undefined;
    if (![kept.lat, kept.lng, kept.zoom].every(Number.isFinite) || Math.abs(kept.lat) > 90) return undefined;
    if (kept.about !== undefined && typeof kept.about !== 'string') return undefined;
    return { ...kept, zoom: Math.min(19, Math.max(2, kept.zoom)) };
  } catch {
    return undefined;
  }
}

/** Only for the page's first map: one made later (after an error, say) starts at what it shows. */
let fresh = true;
export const keptView = (): MapView | undefined => (fresh ? read() : undefined);
export const keptViewUsed = (): void => void (fresh = false);

if (typeof window !== 'undefined') onLeave(keepView);
