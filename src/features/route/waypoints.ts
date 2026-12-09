/**
 * Pure waypoint-list logic for the planner (WORKSTREAM B).
 *
 * The store's `waypoints` doubles as the planner's slot list: an empty slot is
 * a Waypoint with NaN lat/lng (the store's planRoutes() already ignores
 * those). Order is start, stops..., end; `kind` always follows position.
 */
import { haversineM } from '../../shared/geo';
import type { LatLng, Waypoint } from '../../shared/types';

/** Most points the server accepts in one request (MAX_WAYPOINTS in server/routes/routing.ts). */
export const MAX_WAYPOINT_SLOTS = 25;

let counter = 0;
export const newWaypointId = () => `wp-${Date.now().toString(36)}-${(counter++).toString(36)}`;

export const isFilled = (w: Pick<Waypoint, 'lat' | 'lng'>): boolean => Number.isFinite(w.lat) && Number.isFinite(w.lng);

export const emptySlot = (kind: Waypoint['kind'] = 'stop'): Waypoint => ({ id: newWaypointId(), kind, label: '', lat: NaN, lng: NaN });

/** Re-derives `kind` from position. */
export function withKinds(list: readonly Waypoint[]): Waypoint[] {
  return list.map((w, i) => {
    const kind: Waypoint['kind'] = i === 0 ? 'start' : i === list.length - 1 ? 'end' : 'stop';
    return w.kind === kind ? w : { ...w, kind };
  });
}

/** Guarantees at least a start and a destination slot. */
export function ensureSlots(list: readonly Waypoint[]): Waypoint[] {
  const out = [...list];
  while (out.length < 2) out.push(emptySlot());
  return withKinds(out);
}

/** Display name of a slot by position ("Start", "Stop 2", "Destination"). */
export function slotName(list: readonly Waypoint[], index: number): string {
  if (index === 0) return 'Start';
  if (index === list.length - 1) return 'Destination';
  return `Stop ${index}`;
}

export function updateSlot(list: readonly Waypoint[], id: string, patch: Partial<Omit<Waypoint, 'id' | 'kind'>>): Waypoint[] {
  return list.map((w) => (w.id === id ? { ...w, ...patch } : w));
}

export function clearSlot(list: readonly Waypoint[], id: string): Waypoint[] {
  return updateSlot(list, id, { lat: NaN, lng: NaN, label: '' });
}

/** Adds an empty stop just before the destination. */
export function addStop(list: readonly Waypoint[]): Waypoint[] {
  const base = ensureSlots(list);
  return withKinds([...base.slice(0, -1), emptySlot(), base[base.length - 1]]);
}

/** Removes a slot; with only two slots left, clears it instead. */
export function removeSlot(list: readonly Waypoint[], id: string): Waypoint[] {
  if (list.length <= 2) return withKinds(clearSlot(list, id));
  return withKinds(list.filter((w) => w.id !== id));
}

/** Moves a slot one position up (-1) or down (+1). */
export function moveSlot(list: readonly Waypoint[], id: string, dir: -1 | 1): Waypoint[] {
  const i = list.findIndex((w) => w.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return [...list];
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return withKinds(out);
}

/** Swaps start and destination (and reverses stops). */
export function reverseSlots(list: readonly Waypoint[]): Waypoint[] {
  return withKinds([...list].reverse());
}

/**
 * Click-to-fill: the first empty slot in the order start -> destination ->
 * stops; when everything is filled, a new stop is inserted where it adds the
 * least straight-line detour (so clicks along the way become "via" points).
 */
export function fillNext(list: readonly Waypoint[], p: LatLng, label: string): { waypoints: Waypoint[]; id: string } {
  const base = ensureSlots(list);
  const order = [0, base.length - 1, ...base.map((_, i) => i).slice(1, -1)];
  const target = order.find((i) => !isFilled(base[i]));
  if (target !== undefined) {
    const id = base[target].id;
    return { waypoints: updateSlot(base, id, { lat: p.lat, lng: p.lng, label }), id };
  }
  const slot: Waypoint = { ...emptySlot(), lat: p.lat, lng: p.lng, label };
  let bestAt = base.length - 1;
  let bestCost = Infinity;
  for (let i = 1; i < base.length; i++) {
    const cost = haversineM(base[i - 1], p) + haversineM(p, base[i]) - haversineM(base[i - 1], base[i]);
    if (cost < bestCost) {
      bestCost = cost;
      bestAt = i;
    }
  }
  return { waypoints: withKinds([...base.slice(0, bestAt), slot, ...base.slice(bestAt)]), id: slot.id };
}

/** "37.44190, -122.14300" style label for a raw point. */
export const coordLabel = (p: LatLng) => `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
