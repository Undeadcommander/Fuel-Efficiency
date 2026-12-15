/** Road-tile builder steps (see scripts/build-road-tiles.ts for how to run them). */
import path from 'node:path';
import { roadTileKey, type CurvyStretch, type RoadClassCode, type RoadTile, type ScenicKind, type ScenicPoint } from '../../../src/shared/roadTiles';
import type { LatLng } from '../../../src/shared/types';
import { centroid, chainWays, curvyStretches, isUnpaved, roadClassOf, roadNameOf, scenicKindOf, type RoadLine, type RoadWay } from './curvy';
import { readPbf } from './pbf';

/** Most stretches and scenic stops kept per tile (the curviest, and viewpoints/waterfalls first). */
const MAX_STRETCHES_PER_TILE = 500;
const MAX_SCENIC_PER_TILE = 400;
const SCENIC_ORDER: Record<ScenicKind, number> = { viewpoint: 0, waterfall: 1, park: 2, picnic: 3 };

interface ExtractStretch extends CurvyStretch {
  wayIds: number[];
}
interface ExtractScenic extends ScenicPoint {
  id: string;
}
export interface ExtractResult {
  source: string;
  stretches: ExtractStretch[];
  scenic: ExtractScenic[];
}

class GrowableIds {
  a = new Float64Array(1 << 20);
  n = 0;
  push(x: number): void {
    if (this.n === this.a.length) {
      const b = new Float64Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = x;
  }
  /** Sorted, without duplicates. */
  sortedUnique(): Float64Array {
    const s = this.a.subarray(0, this.n).sort();
    let w = 0;
    for (let i = 0; i < s.length; i++) if (i === 0 || s[i] !== s[w - 1]) s[w++] = s[i]!;
    return s.slice(0, w);
  }
}

function indexOf(sorted: Float64Array, id: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = sorted[mid]!;
    if (v === id) return mid;
    if (v < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

interface WayInfo extends RoadWay {
  cls: RoadClassCode;
  unpaved: boolean;
  name: string;
}

export function extract(file: string, log = console.log): ExtractResult {
  const t0 = Date.now();
  const roads: WayInfo[] = [];
  const parks: Array<{ id: number; kind: ScenicKind; name: string; refs: number[] }> = [];
  const needed = new GrowableIds();
  readPbf(file, {
    way: (w) => {
      const cls = roadClassOf(w.tags);
      const name = cls ? roadNameOf(w.tags) : '';
      // Unnamed roads are mostly parking-lot, campus and industrial loops, and a drive can't be described by them.
      if (cls && name) {
        roads.push({ id: w.id, key: name.toLowerCase(), refs: w.refs, cls, unpaved: isUnpaved(w.tags), name });
        for (const r of w.refs) needed.push(r);
        return;
      }
      const kind = scenicKindOf(w.tags);
      if (kind && w.refs.length >= 4 && w.refs[0] === w.refs[w.refs.length - 1]) {
        parks.push({ id: w.id, kind, name: (w.tags.get('name') ?? '').slice(0, 120), refs: w.refs });
        for (const r of w.refs) needed.push(r);
      }
    },
  });
  const ids = needed.sortedUnique();
  log(`  ${path.basename(file)}: ${roads.length} road ways, ${ids.length} nodes needed (${((Date.now() - t0) / 1000).toFixed(0)} s)`);

  const lat = new Float64Array(ids.length).fill(NaN);
  const lng = new Float64Array(ids.length).fill(NaN);
  const scenic: ExtractScenic[] = [];
  let ptr = 0;
  let lastId = -Infinity;
  readPbf(file, {
    node: (n) => {
      if (n.tags) {
        const kind = scenicKindOf(n.tags);
        if (kind) scenic.push({ id: `n${n.id}`, kind, name: (n.tags.get('name') ?? '').slice(0, 120), lat: n.lat, lng: n.lng });
      }
      // Extracts list nodes by ascending id, so the needed ids are matched by walking forward (binary search if not).
      if (n.id < lastId) ptr = Math.max(0, indexOf(ids, n.id));
      lastId = n.id;
      while (ptr < ids.length && ids[ptr]! < n.id) ptr++;
      if (ptr < ids.length && ids[ptr] === n.id) {
        lat[ptr] = n.lat;
        lng[ptr] = n.lng;
      }
    },
  });
  const coordOf = (node: number): LatLng | undefined => {
    const i = indexOf(ids, node);
    return i >= 0 && !Number.isNaN(lat[i]!) ? { lat: lat[i]!, lng: lng[i]! } : undefined;
  };

  for (const p of parks) {
    const c = centroid(p.refs.map(coordOf).filter((x): x is LatLng => Boolean(x)));
    if (c) scenic.push({ id: `w${p.id}`, kind: p.kind, name: p.name, ...c });
  }

  const stretches: ExtractStretch[] = [];
  for (const chain of chainWays(roads, coordOf)) {
    // A node missing from the extract (the road leaves it) splits the road.
    let line: RoadLine = { points: [], cls: [], unpaved: [] };
    let lineWays = new Set<number>();
    const flush = () => {
      if (line.points.length >= 3) {
        const name = roads[chain.segWays[0]!]!.name;
        for (const s of curvyStretches(line, name)) stretches.push({ ...s, wayIds: [...lineWays] });
      }
      line = { points: [], cls: [], unpaved: [] };
      lineWays = new Set();
    };
    for (let i = 0; i < chain.nodes.length; i++) {
      const c = coordOf(chain.nodes[i]!);
      if (!c) {
        flush();
        continue;
      }
      if (line.points.length && i > 0) {
        const w = roads[chain.segWays[i - 1]!]!;
        line.cls.push(w.cls);
        line.unpaved.push(w.unpaved);
        lineWays.add(w.id);
      }
      line.points.push(c);
    }
    flush();
  }
  log(`  ${path.basename(file)}: ${stretches.length} curvy stretches, ${scenic.length} scenic stops (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  return { source: path.basename(file), stretches, scenic };
}

/** Joins extracts: a stretch mostly made of ways another extract already gave is the same road, kept once. */
export function mergeExtracts(results: readonly ExtractResult[]): Map<string, RoadTile> {
  const all = results.flatMap((r) => r.stretches.map((s) => ({ s, source: r.source })));
  all.sort((a, b) => b.s.lengthM - a.s.lengthM || b.s.curvature - a.s.curvature);
  const claimedBy = new Map<number, string>();
  const tiles = new Map<string, RoadTile>();
  const tile = (p: LatLng) => {
    const k = roadTileKey(p);
    let t = tiles.get(k);
    if (!t) tiles.set(k, (t = { stretches: [], scenic: [] }));
    return t;
  };
  for (const { s, source } of all) {
    const other = s.wayIds.filter((id) => {
      const by = claimedBy.get(id);
      return by !== undefined && by !== source;
    }).length;
    if (other >= s.wayIds.length / 2) continue;
    for (const id of s.wayIds) if (!claimedBy.has(id)) claimedBy.set(id, source);
    const { wayIds: _ways, ...stretch } = s;
    tile(stretch.points[Math.floor(stretch.points.length / 2)]!).stretches.push(stretch);
  }
  const seen = new Set<string>();
  for (const r of results) {
    for (const { id, ...p } of r.scenic) {
      if (seen.has(id)) continue;
      seen.add(id);
      tile(p).scenic.push(p);
    }
  }
  for (const t of tiles.values()) {
    t.stretches.sort((a, b) => b.curvature - a.curvature);
    t.stretches.length = Math.min(t.stretches.length, MAX_STRETCHES_PER_TILE);
    t.scenic.sort((a, b) => SCENIC_ORDER[a.kind] - SCENIC_ORDER[b.kind] || Number(!a.name) - Number(!b.name));
    t.scenic.length = Math.min(t.scenic.length, MAX_SCENIC_PER_TILE);
  }
  return tiles;
}

