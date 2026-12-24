/** Stop signs, traffic lights and the pieces of road around them, from one OpenStreetMap extract. */
import path from 'node:path';
import { readPbf } from '../roadTiles/pbf';
import {
  NODE_TAG_KEYS,
  NON_VEHICULAR_HIGHWAY,
  WAY_TAG_KEYS,
  buildTilesFromElements,
  isControlNode,
  pickTags,
  type ControlNode,
  type ControlTile,
  type ControlWay,
  type LL,
  type RawElement,
} from './tiles';

/** Vertices kept on each side of a control when a road is cut down before the exact, distance-based trim. */
const WINDOW = 8;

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
}

const tagsOf = (tags: Map<string, string>, keys: readonly string[]) => pickTags(Object.fromEntries(tags), keys);
/** About 0.1 m: plenty for matching, and it compresses far better than the raw doubles. */
const round = (x: number) => Math.round(x * 1e6) / 1e6;

export function extractControlTiles(file: string, log = console.log): Map<string, ControlTile> {
  const t0 = Date.now();
  // ---- Pass 1: the controls, and every drivable road's node ids (packed; tags are re-read for the few we keep) ----
  const controls = new Map<number, ControlNode & { type: 'node' }>();
  const signs = new Set<number>();
  const refs = new GrowableIds();
  const ends = new GrowableIds();
  const wayIds = new GrowableIds();
  readPbf(file, {
    node: (n) => {
      if (!n.tags?.has('highway')) return;
      const tags = tagsOf(n.tags, NODE_TAG_KEYS);
      if (!tags || !isControlNode(tags)) return;
      controls.set(n.id, { type: 'node', id: n.id, lat: round(n.lat), lon: round(n.lng), tags });
      if (tags.highway === 'stop' || tags.highway === 'give_way') signs.add(n.id);
    },
    way: (w) => {
      const hw = w.tags.get('highway');
      if (!hw || NON_VEHICULAR_HIGHWAY.has(hw) || w.refs.length < 2) return;
      for (const r of w.refs) refs.push(r);
      ends.push(refs.n);
      wayIds.push(w.id);
    },
  });

  // ---- Which roads matter: those with a control on them, and (for signs) the cross streets just past the sign ----
  const lo = new Int32Array(wayIds.n).fill(-1);
  const hi = new Int32Array(wayIds.n).fill(-1);
  const keep = (w: number, i: number) => {
    if (lo[w]! < 0 || i < lo[w]!) lo[w] = i;
    if (i > hi[w]!) hi[w] = i;
  };
  const eachWay = (fn: (w: number, start: number, end: number) => void) => {
    let start = 0;
    for (let w = 0; w < wayIds.n; w++) {
      const end = ends.a[w]!;
      fn(w, start, end);
      start = end;
    }
  };
  const nearSign = new Set<number>();
  const roadEnds = new Set<number>();
  eachWay((w, start, end) => {
    for (let i = start; i < end; i++) {
      const id = refs.a[i]!;
      if (!controls.has(id)) continue;
      keep(w, i - start);
      if (!signs.has(id)) continue;
      for (let j = Math.max(start, i - WINDOW); j <= Math.min(end - 1, i + WINDOW); j++) nearSign.add(refs.a[j]!);
      if (i - WINDOW <= start) roadEnds.add(refs.a[start]!);
      if (i + WINDOW >= end - 1) roadEnds.add(refs.a[end - 1]!);
    }
  });
  // A road often splits just before the junction (turn lanes): follow the next piece to the street it meets.
  const nextPieces = new Set<number>();
  eachWay((w, start, end) => {
    for (let i = start; i < end; i++) {
      const id = refs.a[i]!;
      if (nearSign.has(id)) keep(w, i - start);
      if (!roadEnds.has(id)) continue;
      for (let j = Math.max(start, i - WINDOW); j <= Math.min(end - 1, i + WINDOW); j++) nextPieces.add(refs.a[j]!);
    }
  });
  eachWay((w, start, end) => {
    for (let i = start; i < end; i++) if (nextPieces.has(refs.a[i]!)) keep(w, i - start);
  });

  const kept = new Map<number, number[]>();
  const coords = new Map<number, LL | undefined>();
  eachWay((w, start, end) => {
    if (lo[w]! < 0) return;
    const from = Math.max(start, start + lo[w]! - WINDOW);
    const to = Math.min(end, start + hi[w]! + WINDOW + 1);
    if (to - from < 2) return;
    const ids = Array.from(refs.a.subarray(from, to));
    kept.set(wayIds.a[w]!, ids);
    for (const id of ids) coords.set(id, undefined);
  });
  const roads = wayIds.n;
  refs.a = ends.a = wayIds.a = new Float64Array(0);

  // ---- Pass 2: coordinates and tags of what is kept ----
  const elements: RawElement[] = [...controls.values()];
  readPbf(file, {
    node: (n) => {
      if (coords.has(n.id)) coords.set(n.id, { lat: round(n.lat), lon: round(n.lng) });
    },
    way: (w) => {
      const ids = kept.get(w.id);
      if (!ids) return;
      const nodes: number[] = [];
      const geometry: LL[] = [];
      for (const id of ids) {
        const c = coords.get(id);
        if (!c) continue;
        nodes.push(id);
        geometry.push(c);
      }
      if (nodes.length >= 2) elements.push({ type: 'way', id: w.id, nodes, geometry, tags: tagsOf(w.tags, WAY_TAG_KEYS) });
    },
  });
  coords.clear();
  kept.clear();
  const tiles = buildTilesFromElements(elements);
  log(`  ${path.basename(file)}: ${controls.size} controls (${signs.size} signs) on ${roads} roads, ${tiles.size} tiles, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  return tiles;
}

/** The same tile from neighboring extracts: every control and road once (the longer piece of a road wins). */
export function mergeControlTiles(parts: readonly ControlTile[]): ControlTile {
  if (parts.length === 1) return parts[0]!;
  const nodes = new Map<number, ControlNode>();
  const ways = new Map<number, ControlWay>();
  for (const p of parts) {
    for (const n of p.nodes) nodes.set(n.id, n);
    for (const w of p.ways) {
      const have = ways.get(w.id);
      if (!have || w.geometry.length > have.geometry.length) ways.set(w.id, w);
    }
  }
  return { nodes: [...nodes.values()], ways: [...ways.values()] };
}
