/**
 * Cuts OpenStreetMap roads down to the pieces around stop signs and lights and sorts them into 0.1° tiles (the shape
 * server/lib/controlTiles.ts reads).
 */
export interface LL {
  lat: number;
  lon: number;
}
export interface ControlNode extends LL {
  id: number;
  tags: Record<string, string>;
}
export interface ControlWay {
  id: number;
  nodes?: number[];
  geometry: LL[];
  tags: Record<string, string>;
}
export interface ControlTile {
  nodes: ControlNode[];
  ways: ControlWay[];
}
/** A raw OSM / Overpass element: ways carry inline geometry or refer to node elements. */
export interface RawElement {
  type?: string;
  id?: unknown;
  lat?: unknown;
  lon?: unknown;
  tags?: unknown;
  nodes?: unknown;
  geometry?: unknown;
}

const EARTH_R_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

const WAY_TRIM_MARGIN_M = 30;
const CROSS_WALK_MAX_M = 30;
const MAX_BEARING_DIFF_DEG = 35;
/** ~55 m halo around tile seams so routes right along a 0.1° edge still get boundary controls & cross streets. */
const BOUNDARY_HALO_DEG = 0.0005;

const NON_INTERSECTION_SIGNALS = new Set(['level_crossing', 'emergency', 'ramp_meter', 'blinker']);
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
];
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
];

interface P {
  lat: number;
  lng: number;
}
const ll = (g: LL): P => ({ lat: g.lat, lng: g.lon });

function haversineM(a: P, b: P): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * DEG_TO_RAD) * Math.cos(b.lat * DEG_TO_RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function bearingDeg(a: P, b: P): number {
  const y = Math.sin((b.lng - a.lng) * DEG_TO_RAD) * Math.cos(b.lat * DEG_TO_RAD);
  const x =
    Math.cos(a.lat * DEG_TO_RAD) * Math.sin(b.lat * DEG_TO_RAD) -
    Math.sin(a.lat * DEG_TO_RAD) * Math.cos(b.lat * DEG_TO_RAD) * Math.cos((b.lng - a.lng) * DEG_TO_RAD);
  return ((Math.atan2(y, x) * RAD_TO_DEG) + 360) % 360;
}

function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

const isFiniteNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const validLat = (x: unknown): x is number => isFiniteNumber(x) && Math.abs(x) <= 90;
const validLon = (x: unknown): x is number => isFiniteNumber(x) && Math.abs(x) <= 180;

export function pickTags(raw: unknown, keys: readonly string[]): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  let out: Record<string, string> | undefined;
  for (const k of keys) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.length > 0 && v.length <= 200) (out ??= {})[k] = v;
  }
  return out;
}

export function isControlNode(tags: Record<string, string> | undefined): tags is Record<string, string> {
  if (!tags) return false;
  const hw = tags.highway;
  if (hw === 'stop' || hw === 'give_way') return true;
  if (hw === 'traffic_signals') return !NON_INTERSECTION_SIGNALS.has(tags.traffic_signals ?? '');
  if (hw === 'crossing' && (tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes')) return true;
  return false;
}

function trimWay(nodes: number[], geometry: LL[], keepIds: ReadonlySet<number>): { nodes: number[]; geometry: LL[] } | undefined {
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
  if (a > 0) a--;
  let b = hi;
  while (b < geometry.length - 1 && haversineM(ll(geometry[hi]), ll(geometry[b + 1])) < WAY_TRIM_MARGIN_M) b++;
  if (b < geometry.length - 1) b++;
  if (a === 0 && b === geometry.length - 1) return { nodes, geometry };
  return { nodes: nodes.slice(a, b + 1), geometry: geometry.slice(a, b + 1) };
}

function addNearbyJunctionIds(rawWays: readonly ControlWay[], priorityIds: ReadonlySet<number>, keepIds: Set<number>): void {
  const waysByNode = new Map<number, ControlWay[]>();
  for (const w of rawWays) {
    if (!w.nodes) continue;
    for (const nid of new Set(w.nodes)) {
      let list = waysByNode.get(nid);
      if (!list) waysByNode.set(nid, (list = []));
      list.push(w);
    }
  }

  let seen = new Set<string>();
  const walk = (w: ControlWay, startIdx: number, step: number, startDistM: number, visitedWays: Set<number>) => {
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
              for (const nStep of [1, -1]) {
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

function tileKeysForPoint(lat: number, lon: number): string[] {
  const latMin = Math.floor((lat - BOUNDARY_HALO_DEG) * 10);
  const latMax = Math.floor((lat + BOUNDARY_HALO_DEG) * 10);
  const lngMin = Math.floor((lon - BOUNDARY_HALO_DEG) * 10);
  const lngMax = Math.floor((lon + BOUNDARY_HALO_DEG) * 10);
  const keys: string[] = [];
  for (let la = latMin; la <= latMax; la++) {
    for (let lo = lngMin; lo <= lngMax; lo++) {
      keys.push(`${la}_${lo}`);
    }
  }
  return keys;
}

/**
 * Processes an iterable of raw OSM/Overpass elements into trimmed `0.1° × 0.1°` tile payloads
 * keyed by `<latIdx>_<lngIdx>`.
 */
export function buildTilesFromElements(elements: Iterable<RawElement>): Map<string, ControlTile> {
  const nodes: ControlNode[] = [];
  const nodeCoords = new Map<number, LL>();
  const rawWaysInput: Array<{ el: RawElement; id: number; tags: Record<string, string> }> = [];

  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    if (!isFiniteNumber(el.id)) continue;
    if (el.type === 'node') {
      if (!validLat(el.lat) || !validLon(el.lon)) continue;
      nodeCoords.set(el.id, { lat: el.lat, lon: el.lon });
      const tags = pickTags(el.tags, NODE_TAG_KEYS);
      if (isControlNode(tags)) {
        nodes.push({ id: el.id, lat: el.lat, lon: el.lon, tags });
      }
    } else if (el.type === 'way') {
      const tags = pickTags(el.tags, WAY_TAG_KEYS);
      if (!tags?.highway || NON_VEHICULAR_HIGHWAY.has(tags.highway)) continue;
      rawWaysInput.push({ el, id: el.id, tags });
    }
  }

  const rawWays: ControlWay[] = [];
  for (const { el, id, tags } of rawWaysInput) {
    const geometry: LL[] = [];
    const nodeIds: number[] = [];
    let idsOk = false;

    if (Array.isArray(el.geometry)) {
      const rawNodes = Array.isArray(el.nodes) && el.nodes.length === el.geometry.length ? el.nodes : undefined;
      idsOk = Boolean(rawNodes);
      for (let i = 0; i < el.geometry.length; i++) {
        const g = el.geometry[i];
        if (!g || typeof g !== 'object' || !validLat(g.lat) || !validLon(g.lon)) continue;
        geometry.push({ lat: g.lat, lon: g.lon });
        if (rawNodes) {
          if (isFiniteNumber(rawNodes[i])) nodeIds.push(rawNodes[i]);
          else idsOk = false;
        }
      }
    } else if (Array.isArray(el.nodes)) {
      idsOk = true;
      for (const nid of el.nodes) {
        if (!isFiniteNumber(nid)) {
          idsOk = false;
          continue;
        }
        const pt = nodeCoords.get(nid);
        if (!pt) {
          idsOk = false;
          break;
        }
        nodeIds.push(nid);
        geometry.push(pt);
      }
    }

    if (geometry.length < 2) continue;
    rawWays.push({ id, geometry, tags, ...(idsOk ? { nodes: nodeIds } : {}) });
  }
  nodeCoords.clear();

  const controlIds = new Set(nodes.map((n) => n.id));
  const keepIds = new Set(controlIds);
  const priorityIds = new Set(
    nodes.filter((n) => n.tags?.highway === 'stop' || n.tags?.highway === 'give_way').map((n) => n.id),
  );
  if (priorityIds.size > 0) {
    addNearbyJunctionIds(rawWays, priorityIds, keepIds);
  }

  const ways: ControlWay[] = [];
  for (const w of rawWays) {
    if (w.nodes) {
      const trimmed = trimWay(w.nodes, w.geometry, keepIds);
      if (!trimmed) continue;
      ways.push({ id: w.id, nodes: trimmed.nodes, geometry: trimmed.geometry, tags: w.tags });
    } else {
      ways.push({ id: w.id, geometry: w.geometry, tags: w.tags });
    }
  }

  const tiles = new Map<string, { nodes: Map<number, ControlNode>; ways: Map<number, ControlWay> }>();
  const getBucket = (tileId: string) => {
    let b = tiles.get(tileId);
    if (!b) tiles.set(tileId, (b = { nodes: new Map(), ways: new Map() }));
    return b;
  };

  for (const n of nodes) {
    for (const tid of tileKeysForPoint(n.lat, n.lon)) {
      getBucket(tid).nodes.set(n.id, n);
    }
  }

  for (const w of ways) {
    const touched = new Set<string>();
    for (const g of w.geometry) {
      for (const tid of tileKeysForPoint(g.lat, g.lon)) touched.add(tid);
    }
    for (const tid of touched) {
      const b = tiles.get(tid);
      // Only populate tiles that actually contain at least one control node (or vertex of a kept way).
      if (b) b.ways.set(w.id, w);
    }
  }

  const out = new Map<string, ControlTile>();
  for (const [tid, b] of tiles) {
    if (b.nodes.size === 0) continue;
    out.set(tid, {
      nodes: [...b.nodes.values()],
      ways: [...b.ways.values()],
    });
  }
  return out;
}
