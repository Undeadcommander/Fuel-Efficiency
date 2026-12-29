/**
 * Single source of truth for OpenStreetMap traffic-control tag filters, node classification,
 * and geometry trimming shared by:
 *   - `scripts/lib/controlTiles/tiles.ts` (offline static tile builder)
 *   - `server/lib/controlTiles.ts` (static tile reader/validator)
 *   - `server/lib/trafficControls.ts` (Overpass fallback and route matching)
 *
 * IMPORTANT: Any rule change here (tags, filtered highways/signals, trim margins, or junction
 * walking) also requires rebuilding the static control tiles (`scripts/build-control-tiles.ts`)
 * so prebuilt packs stay in sync with the Overpass fallback.
 *
 * Keep this module free of runtime imports from `trafficControls.ts` to avoid import cycles.
 */
import { bearingDeg, haversineM } from '../../src/shared/geo';
import type { LatLng } from '../../src/shared/types';

/** Geometry retained on each side of a control. Also bounds the search for corroborating signals. */
export const WAY_TRIM_MARGIN_M = 30;
/** Max walk distance forward from an approach-mounted stop/yield node to find its cross-street junction. */
export const CROSS_WALK_MAX_M = 30;
export const MAX_BEARING_DIFF_DEG = 35;

/** `traffic_signals=*` values that are not a stop-and-wait intersection light. */
export const NON_INTERSECTION_SIGNALS = new Set(['level_crossing', 'emergency', 'ramp_meter', 'blinker']);

export const NON_VEHICULAR_HIGHWAY = new Set([
  'footway',
  'cycleway',
  'path',
  'pedestrian',
  'steps',
  'bridleway',
  'corridor',
  'construction',
  'proposed',
  'platform',
  'elevator',
]);

export const NODE_TAG_KEYS = [
  'highway',
  'stop',
  'direction',
  'stop:direction',
  'traffic_signals',
  'traffic_signals:direction',
  'crossing',
  'crossing:signals',
] as const;

export const WAY_TAG_KEYS = [
  'highway',
  'oneway',
  'junction',
  'bridge',
  'tunnel',
  'layer',
  'name',
  'ref',
  'service',
  'lanes',
  'lanes:forward',
  'lanes:backward',
  'turn:lanes',
  'turn:lanes:forward',
  'turn:lanes:backward',
  'maxspeed',
] as const;

export interface OsmLatLon {
  lat: number;
  lon: number;
}

export interface TrimmableWay {
  id: number;
  nodes?: number[];
  geometry: OsmLatLon[];
  tags: Record<string, string>;
}

const ll = (g: OsmLatLon): LatLng => ({ lat: g.lat, lng: g.lon });

/** Smallest unsigned angular difference in degrees [0, 180]. */
export function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

export const isFiniteNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
export const validLat = (x: unknown): x is number => isFiniteNumber(x) && Math.abs(x) <= 90;
export const validLon = (x: unknown): x is number => isFiniteNumber(x) && Math.abs(x) <= 180;

export function pickTags(raw: unknown, keys: readonly string[]): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  let out: Record<string, string> | undefined;
  for (const k of keys) {
    const v = src[k];
    if (typeof v === 'string' && v.length > 0 && v.length <= 200) (out ??= {})[k] = v;
  }
  return out;
}

export function isSignalControlNode(tags: Record<string, string>): boolean {
  if (tags.highway === 'traffic_signals') return !NON_INTERSECTION_SIGNALS.has(tags.traffic_signals ?? '');
  if (tags.highway === 'crossing' && (tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes')) return true;
  return false;
}

export function isControlNode(tags: Record<string, string> | undefined): tags is Record<string, string> {
  if (!tags) return false;
  const hw = tags.highway;
  if (hw === 'stop' || hw === 'give_way') return true;
  return isSignalControlNode(tags);
}

/** Keeps only the part of a way that matchControls can use: >= WAY_TRIM_MARGIN_M of geometry around each kept node. */
export function trimWay(
  nodes: number[],
  geometry: OsmLatLon[],
  keepIds: ReadonlySet<number>,
): { nodes: number[]; geometry: OsmLatLon[] } | undefined {
  let lo = -1;
  let hi = -1;
  for (let i = 0; i < nodes.length; i++) {
    if (!keepIds.has(nodes[i])) continue;
    if (lo < 0) lo = i;
    hi = i;
  }
  if (lo < 0) return undefined;
  let a = lo;
  while (a > 0 && haversineM(ll(geometry[a - 1]), ll(geometry[lo])) < WAY_TRIM_MARGIN_M) a--;
  if (a > 0) a--; // include the first vertex at/after the margin
  let b = hi;
  while (b < geometry.length - 1 && haversineM(ll(geometry[hi]), ll(geometry[b + 1])) < WAY_TRIM_MARGIN_M) b++;
  if (b < geometry.length - 1) b++;
  if (a === 0 && b === geometry.length - 1) return { nodes, geometry };
  return { nodes: nodes.slice(a, b + 1), geometry: geometry.slice(a, b + 1) };
}

/**
 * Adds junction node IDs within CROSS_WALK_MAX_M along a way from any stop/yield node
 * so `trimWay` retains both the junction on the route way and the crossing street around it.
 */
export function addNearbyJunctionIds(
  rawWays: readonly TrimmableWay[],
  priorityIds: ReadonlySet<number>,
  keepIds: Set<number>,
): void {
  const waysByNode = new Map<number, TrimmableWay[]>();
  for (const w of rawWays) {
    if (!w.nodes) continue;
    for (const nid of new Set(w.nodes)) {
      let list = waysByNode.get(nid);
      if (!list) waysByNode.set(nid, (list = []));
      list.push(w);
    }
  }

  // Each (way, vertex, direction) is walked at most once per start node. Copying the visited set per branch
  // made duplicated/overlapping ways exponential (k=3 parallel copies took ~20 s and blocked the event loop).
  let seen = new Set<string>();
  const walk = (w: TrimmableWay, startIdx: number, step: 1 | -1, startDistM: number, visitedWays: Set<number>) => {
    const visitKey = `${w.id}:${startIdx}:${step}`;
    if (seen.has(visitKey) || seen.size > 2_000) return;
    seen.add(visitKey);
    const nodes = w.nodes!;
    const geom = w.geometry;
    let distM = startDistM;
    let idx = startIdx;
    while (true) {
      const nextIdx = idx + step;
      if (nextIdx < 0 || nextIdx >= nodes.length) {
        if (distM < CROSS_WALK_MAX_M && geom.length >= 2) {
          const prevIdx = idx - step;
          const inBrg = prevIdx >= 0 && prevIdx < geom.length ? bearingDeg(ll(geom[prevIdx]), ll(geom[idx])) : undefined;
          for (const nw of waysByNode.get(nodes[idx]) ?? []) {
            if (visitedWays.has(nw.id) || !nw.nodes) continue;
            for (let ni = 0; ni < nw.nodes.length; ni++) {
              if (nw.nodes[ni] !== nodes[idx]) continue;
              for (const nStep of [1, -1] as const) {
                const nNext = ni + nStep;
                if (nNext < 0 || nNext >= nw.nodes.length) continue;
                if (inBrg !== undefined) {
                  const outBrg = bearingDeg(ll(nw.geometry[ni]), ll(nw.geometry[nNext]));
                  if (angleDiffDeg(outBrg, inBrg) > MAX_BEARING_DIFF_DEG) continue;
                }
                visitedWays.add(nw.id);
                walk(nw, ni, nStep, distM, visitedWays);
              }
            }
          }
        }
        break;
      }
      distM += haversineM(ll(geom[idx]), ll(geom[nextIdx]));
      if (distM > CROSS_WALK_MAX_M) break;
      idx = nextIdx;
      const nid = nodes[idx];
      if ((waysByNode.get(nid)?.length ?? 0) >= 2) keepIds.add(nid);
    }
  };

  for (const w of rawWays) {
    if (!w.nodes) continue;
    for (let i = 0; i < w.nodes.length; i++) {
      if (!priorityIds.has(w.nodes[i])) continue;
      seen = new Set();
      walk(w, i, 1, 0, new Set([w.id]));
      seen = new Set();
      walk(w, i, -1, 0, new Set([w.id]));
    }
  }
}
