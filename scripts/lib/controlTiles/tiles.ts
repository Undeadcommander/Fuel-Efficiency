/**
 * Cuts OpenStreetMap roads down to the pieces around stop signs and lights and sorts them into 0.1° tiles (the shape
 * server/lib/controlTiles.ts reads).
 */
import {
  addNearbyJunctionIds,
  isControlNode,
  isFiniteNumber,
  NODE_TAG_KEYS,
  NON_VEHICULAR_HIGHWAY,
  pickTags,
  trimWay,
  validLat,
  validLon,
  WAY_TAG_KEYS,
} from '../../../server/lib/osmControlRules';

export { isControlNode, NODE_TAG_KEYS, NON_VEHICULAR_HIGHWAY, pickTags, WAY_TAG_KEYS };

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

/** ~55 m halo around tile seams so routes right along a 0.1° edge still get boundary controls & cross streets. */
const BOUNDARY_HALO_DEG = 0.0005;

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
