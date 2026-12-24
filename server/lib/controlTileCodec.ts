/**
 * The compact form of a control tile: shared vertices and tags are listed once and everything is stored as small
 * differences. Half the download of the plain { nodes, ways } form and a quarter of the JSON to parse.
 */
interface PlainNode {
  id: number;
  lat: number;
  lon: number;
  tags?: Record<string, string>;
}
interface PlainWay {
  id: number;
  nodes?: number[];
  geometry?: Array<{ lat: number; lon: number }>;
  tags?: Record<string, string>;
}
export interface PlainTile {
  nodes: PlainNode[];
  ways: PlainWay[];
}
interface CompactTile {
  v: 1;
  /** Vertices by ascending id, each list as differences: ids, latitudes and longitudes (1e-6 degrees). */
  p: [ids: number[], lats: number[], lons: number[]];
  /** Controls: [vertex, tags, vertex, tags, ...]. */
  n: number[];
  /** Roads: [id, tags, ...vertices as differences]. */
  w: number[][];
  t: Array<Record<string, string>>;
}

const E6 = 1e6;
const deltas = (xs: readonly number[]) => xs.map((x, i) => (i ? x - xs[i - 1]! : x));
export function compactTile(tile: PlainTile): CompactTile {
  const points = new Map<number, { lat: number; lon: number }>();
  const ways = tile.ways.filter((w) => w.nodes && w.geometry && w.nodes.length === w.geometry.length);
  for (const w of ways) w.nodes!.forEach((id, i) => points.set(id, w.geometry![i]!));
  for (const n of tile.nodes) points.set(n.id, n);
  const ids = [...points.keys()].sort((a, b) => a - b);
  const indexOf = new Map(ids.map((id, i) => [id, i]));
  const t: CompactTile['t'] = [];
  const tagIndex = new Map<string, number>();
  const tag = (tags: Record<string, string> = {}) => {
    const k = JSON.stringify(tags);
    let i = tagIndex.get(k);
    if (i === undefined) {
      tagIndex.set(k, (i = t.length));
      t.push(tags);
    }
    return i;
  };
  return {
    v: 1,
    p: [deltas(ids), deltas(ids.map((id) => Math.round(points.get(id)!.lat * E6))), deltas(ids.map((id) => Math.round(points.get(id)!.lon * E6)))],
    n: tile.nodes.flatMap((n) => [indexOf.get(n.id)!, tag(n.tags)]),
    w: ways.map((w) => [w.id, tag(w.tags), ...deltas(w.nodes!.map((id) => indexOf.get(id)!))]),
    t,
  };
}

/** A compact tile unpacked into flat arrays: a few MB for the densest city tile, where one object per road takes 30. */
export interface PackedTile {
  ids: Float64Array;
  /** 1e-6 degrees. */
  lats: Int32Array;
  lons: Int32Array;
  /** Controls: [vertex, tags, vertex, tags, ...]. */
  controls: Uint32Array;
  wayIds: Float64Array;
  wayTags: Uint32Array;
  /** Where each road's vertices start in `wayVertices`; one more entry than there are roads. */
  wayStarts: Uint32Array;
  wayVertices: Uint32Array;
  tags: Array<Record<string, string>>;
  bytes: number;
}

/** Running totals of `xs` into `out`; false when something is not a whole number. */
function sumInto(xs: readonly unknown[], out: Float64Array | Int32Array, from = 0): boolean {
  let at = 0;
  for (let i = from; i < xs.length; i++) {
    const d = xs[i];
    if (!Number.isInteger(d)) return false;
    out[i - from] = at += d as number;
  }
  return true;
}

/** Undefined when `raw` is not a compact tile, or is damaged. */
export function packTile(raw: unknown): PackedTile | undefined {
  if (!raw || typeof raw !== 'object' || (raw as { v?: unknown }).v !== 1) return undefined;
  const c = raw as Partial<CompactTile>;
  if (!Array.isArray(c.p) || c.p.length !== 3 || !c.p.every(Array.isArray) || !Array.isArray(c.n) || !Array.isArray(c.w) || !Array.isArray(c.t)) return undefined;
  const count = c.p[0].length;
  if (c.p[1].length !== count || c.p[2].length !== count || c.n.length % 2) return undefined;
  const ids = new Float64Array(count);
  const lats = new Int32Array(count);
  const lons = new Int32Array(count);
  if (!sumInto(c.p[0], ids) || !sumInto(c.p[1], lats) || !sumInto(c.p[2], lons)) return undefined;
  for (let i = 0; i < count; i++) if (Math.abs(lats[i]!) > 90 * E6 || Math.abs(lons[i]!) > 180 * E6) return undefined;

  const vertex = (i: unknown) => Number.isInteger(i) && (i as number) >= 0 && (i as number) < count;
  const tag = (i: unknown) => Number.isInteger(i) && (i as number) >= 0 && (i as number) < c.t!.length;
  for (let i = 0; i < c.n.length; i += 2) if (!vertex(c.n[i]) || !tag(c.n[i + 1])) return undefined;

  let total = 0;
  for (const w of c.w) {
    if (!Array.isArray(w) || w.length < 2) return undefined;
    total += w.length - 2;
  }
  const wayIds = new Float64Array(c.w.length);
  const wayTags = new Uint32Array(c.w.length);
  const wayStarts = new Uint32Array(c.w.length + 1);
  const wayVertices = new Uint32Array(total);
  let at = 0;
  for (let k = 0; k < c.w.length; k++) {
    const w = c.w[k]!;
    if (!Number.isInteger(w[0]) || !tag(w[1])) return undefined;
    wayIds[k] = w[0]!;
    wayTags[k] = w[1]!;
    let v = 0;
    for (let i = 2; i < w.length; i++) {
      if (!Number.isInteger(w[i])) return undefined;
      v += w[i]!;
      if (!vertex(v)) return undefined;
      wayVertices[at++] = v;
    }
    wayStarts[k + 1] = at;
  }
  const controls = Uint32Array.from(c.n);
  const bytes = [ids, lats, lons, controls, wayIds, wayTags, wayStarts, wayVertices].reduce((s, a) => s + a.byteLength, 0) + c.t.length * 300;
  return { ids, lats, lons, controls, wayIds, wayTags, wayStarts, wayVertices, tags: c.t, bytes };
}

/** The controls near a place `near` accepts, and every road with a vertex there; all of the tile without `near`. */
export function unpackTile(p: PackedTile, near?: (lat: number, lon: number) => boolean): PlainTile {
  const keep = near && new Uint8Array(p.ids.length);
  if (near && keep) for (let i = 0; i < keep.length; i++) if (near(p.lats[i]! / E6, p.lons[i]! / E6)) keep[i] = 1;
  const at = (i: number) => ({ lat: p.lats[i]! / E6, lon: p.lons[i]! / E6 });
  const nodes: PlainNode[] = [];
  for (let i = 0; i < p.controls.length; i += 2) {
    const v = p.controls[i]!;
    if (!keep || keep[v]) nodes.push({ id: p.ids[v]!, ...at(v), tags: p.tags[p.controls[i + 1]!] });
  }
  const ways: PlainWay[] = [];
  for (let k = 0; k < p.wayIds.length; k++) {
    const from = p.wayStarts[k]!;
    const to = p.wayStarts[k + 1]!;
    if (keep) {
      let i = from;
      while (i < to && !keep[p.wayVertices[i]!]) i++;
      if (i === to) continue;
    }
    const vertices = Array.from(p.wayVertices.subarray(from, to));
    ways.push({ id: p.wayIds[k]!, tags: p.tags[p.wayTags[k]!], nodes: vertices.map((v) => p.ids[v]!), geometry: vertices.map(at) });
  }
  return { nodes, ways };
}
