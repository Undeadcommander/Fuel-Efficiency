/**
 * Curvy-road analysis for the road-tile builder: which OSM ways count, how ways of one road are joined, and where a
 * road is curvy enough to be worth a drive. Pure functions (no I/O), tested in tests/unit/roadTiles.test.ts.
 *
 * Curvature follows the idea of the open-source "curvature" project (adamfranco/curvature): road length weighted
 * by how tight its bends are. Here the road is first resampled every 20 m and each sample's radius comes from the
 * circle through its neighbors, so sparse OSM nodes and long legs into a junction don't read as bends and about a
 * meter of node jitter reads as straight.
 */
import type { LatLng } from '../../../src/shared/types';
import { STRETCH_POINTS, type CurvyStretch, type RoadClassCode, type ScenicKind } from '../../../src/shared/roadTiles';

export const RESAMPLE_M = 20;
/** A straight run longer than this ends a stretch. */
export const MAX_STRAIGHT_RUN_M = 1_500;
/** Kept stretches: at least this curvature and length. */
export const MIN_STRETCH_CURVATURE = 250;
export const MIN_STRETCH_LENGTH_M = 1_000;
/** Curvy ends are kept with this much road around them. */
const END_MARGIN_M = 100;

const ROAD_CLASSES: Record<string, RoadClassCode> = { trunk: 'k', primary: 'p', secondary: 's', tertiary: 't', unclassified: 'u' };
const NO_ACCESS = new Set(['no', 'private', 'forestry', 'agricultural', 'delivery']);
const UNPAVED = new Set([
  'unpaved',
  'gravel',
  'fine_gravel',
  'dirt',
  'earth',
  'ground',
  'grass',
  'sand',
  'mud',
  'compacted',
  'pebblestone',
  'rock',
  'woodchips',
  'grass_paver',
]);

type Tags = ReadonlyMap<string, string>;

/** The road class of a way that can be part of a spirited drive, or undefined. */
export function roadClassOf(tags: Tags): RoadClassCode | undefined {
  const cls = ROAD_CLASSES[tags.get('highway') ?? ''];
  if (!cls) return undefined;
  if (tags.get('area') === 'yes') return undefined;
  // Roundabouts are tiny loops, all bend and no drive.
  const junction = tags.get('junction');
  if (junction === 'roundabout' || junction === 'circular') return undefined;
  for (const k of ['access', 'vehicle', 'motor_vehicle', 'motorcar']) {
    if (NO_ACCESS.has(tags.get(k) ?? '')) return undefined;
  }
  return cls;
}

export const isUnpaved = (tags: Tags): boolean => UNPAVED.has(tags.get('surface') ?? '') || /^grade[2-5]$/.test(tags.get('tracktype') ?? '');

/** The name a driver would see: the road's name, else its route number. */
export function roadNameOf(tags: Tags): string {
  return (tags.get('name') ?? tags.get('ref') ?? '').trim().slice(0, 120);
}

const BIG_PARK = /\b(state|national|regional|county|provincial)\s+(park|forest|recreation area|seashore|monument|preserve|scenic area)\b|\brecreation area\b|\bnatural area\b|\bwilderness\b/i;

/** The scenic-stop kind of a node or closed way, or undefined. City parks and unnamed parks don't count. */
export function scenicKindOf(tags: Tags): ScenicKind | undefined {
  if (tags.get('tourism') === 'viewpoint') return 'viewpoint';
  if (tags.get('waterway') === 'waterfall' || tags.get('natural') === 'waterfall') return 'waterfall';
  const name = tags.get('name') ?? '';
  if (tags.get('tourism') === 'picnic_site' && name) return 'picnic';
  if (!name) return undefined;
  if (tags.get('boundary') === 'national_park' || tags.get('leisure') === 'nature_reserve') return 'park';
  if ((tags.get('leisure') === 'park' || tags.get('boundary') === 'protected_area') && BIG_PARK.test(name)) return 'park';
  return undefined;
}

// ----- Joining ways into roads -----

export interface RoadWay {
  id: number;
  /** Ways with the same key are one road (name or route number); '' joins nothing. */
  key: string;
  refs: number[];
}

/** One road: ways joined end to end, as node ids, with the ways it used. */
export interface Chain {
  nodes: number[];
  wayIds: number[];
  /** For each segment (nodes[i] to nodes[i+1]), the index of its way in the input. */
  segWays: number[];
}

/**
 * Joins ways of the same road that meet end to end. Where a road forks into more than one continuation, the one
 * that turns least is taken (the others start chains of their own).
 */
export function chainWays(ways: readonly RoadWay[], coordOf: (node: number) => LatLng | undefined): Chain[] {
  const byKey = new Map<string, number[]>();
  ways.forEach((w, i) => {
    if (w.refs.length < 2) return;
    const k = w.key || `#${w.id}`;
    let list = byKey.get(k);
    if (!list) byKey.set(k, (list = []));
    list.push(i);
  });
  const used = new Uint8Array(ways.length);
  const chains: Chain[] = [];
  const bearing = (a: number, b: number): number | undefined => {
    const p = coordOf(a);
    const q = coordOf(b);
    if (!p || !q) return undefined;
    const y = Math.sin(((q.lng - p.lng) * Math.PI) / 180) * Math.cos((q.lat * Math.PI) / 180);
    const x =
      Math.cos((p.lat * Math.PI) / 180) * Math.sin((q.lat * Math.PI) / 180) -
      Math.sin((p.lat * Math.PI) / 180) * Math.cos((q.lat * Math.PI) / 180) * Math.cos(((q.lng - p.lng) * Math.PI) / 180);
    return (Math.atan2(y, x) * 180) / Math.PI;
  };
  const turn = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? 180 : Math.abs(((b - a + 540) % 360) - 180));

  for (const group of byKey.values()) {
    const ends = new Map<number, number[]>();
    for (const i of group) {
      const r = ways[i]!.refs;
      for (const n of [r[0]!, r[r.length - 1]!]) {
        let l = ends.get(n);
        if (!l) ends.set(n, (l = []));
        l.push(i);
      }
    }
    const extend = (nodes: number[], wayIds: number[], segWays: number[]) => {
      for (;;) {
        const last = nodes[nodes.length - 1]!;
        if (nodes.length > 2 && last === nodes[0]) return; // closed loop
        const cands = (ends.get(last) ?? []).filter((i) => !used[i]);
        if (!cands.length) return;
        const inBearing = bearing(nodes[nodes.length - 2]!, last);
        let best = cands[0]!;
        let bestTurn = Infinity;
        for (const i of cands) {
          const r = ways[i]!.refs;
          const next = r[0] === last ? r[1]! : r[r.length - 2]!;
          const t = turn(inBearing, bearing(last, next));
          if (t < bestTurn) {
            bestTurn = t;
            best = i;
          }
        }
        used[best] = 1;
        const r = ways[best]!.refs;
        const seq = r[0] === last ? r : [...r].reverse();
        for (let j = 1; j < seq.length; j++) {
          nodes.push(seq[j]!);
          segWays.push(best);
        }
        wayIds.push(ways[best]!.id);
      }
    };
    for (const i of group) {
      if (used[i]) continue;
      used[i] = 1;
      const nodes = [...ways[i]!.refs];
      const wayIds = [ways[i]!.id];
      const segWays: number[] = new Array<number>(nodes.length - 1).fill(i);
      extend(nodes, wayIds, segWays);
      nodes.reverse();
      wayIds.reverse();
      segWays.reverse();
      extend(nodes, wayIds, segWays);
      chains.push({ nodes, wayIds, segWays });
    }
  }
  return chains;
}

// ----- Curvature -----

/** A road's geometry with what each segment (point i to i+1) is: class and surface. */
export interface RoadLine {
  points: LatLng[];
  cls: RoadClassCode[];
  unpaved: boolean[];
}

interface Sample {
  lat: number;
  lng: number;
  /** Distance from the start, meters. */
  d: number;
  cls: RoadClassCode;
  unpaved: boolean;
  /** Bend radius here, meters (Infinity = straight). */
  r: number;
}

const DEG = Math.PI / 180;

function segLenM(a: LatLng, b: LatLng): number {
  const x = (b.lng - a.lng) * DEG * Math.cos(((a.lat + b.lat) / 2) * DEG);
  const y = (b.lat - a.lat) * DEG;
  return Math.hypot(x, y) * 6_371_008.8;
}

/** Points every `step` meters along the line (and its last point), carrying each source segment's class/surface. */
export function resample(line: RoadLine, step = RESAMPLE_M): Sample[] {
  const out: Sample[] = [];
  const pts = line.points;
  if (pts.length < 2) return out;
  let next = 0;
  let d0 = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const len = segLenM(a, b);
    while (next <= d0 + len) {
      const t = len > 0 ? (next - d0) / len : 0;
      out.push({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t, d: next, cls: line.cls[i]!, unpaved: line.unpaved[i]!, r: Infinity });
      next += step;
    }
    d0 += len;
  }
  const last = pts[pts.length - 1]!;
  if (d0 - out[out.length - 1]!.d > 1) {
    out.push({ lat: last.lat, lng: last.lng, d: d0, cls: line.cls[pts.length - 2]!, unpaved: line.unpaved[pts.length - 2]!, r: Infinity });
  }
  // Radius of the circle through each sample and its neighbors. The road's last sample can be much closer than
  // `step`, and so tiny a triangle reads node jitter as a bend: no radius beside it.
  const lastFull = out.length - 1 - (out.length > 1 && out[out.length - 1]!.d - out[out.length - 2]!.d < step * 0.75 ? 1 : 0);
  for (let i = 1; i < lastFull; i++) {
    const a = out[i - 1]!;
    const b = out[i]!;
    const c = out[i + 1]!;
    const k = Math.cos(b.lat * DEG) * DEG * 6_371_008.8;
    const m = DEG * 6_371_008.8;
    const ax = (a.lng - b.lng) * k;
    const ay = (a.lat - b.lat) * m;
    const cx = (c.lng - b.lng) * k;
    const cy = (c.lat - b.lat) * m;
    const cross = ax * cy - ay * cx;
    if (Math.abs(cross) < 1e-9) continue;
    const ab = Math.hypot(ax, ay);
    const bc = Math.hypot(cx, cy);
    const ac = Math.hypot(cx - ax, cy - ay);
    b.r = (ab * bc * ac) / (2 * Math.abs(cross));
  }
  return out;
}

/** How much a bend of radius r counts (0 = straight). */
export function bendWeight(r: number): number {
  if (r < 30) return 2;
  if (r < 60) return 1.6;
  if (r < 100) return 1.3;
  if (r < 175) return 1;
  return 0;
}

const sampleAt = (s: Sample[], d: number): LatLng => {
  let lo = 0;
  let hi = s.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (s[mid]!.d <= d) lo = mid;
    else hi = mid;
  }
  const a = s[lo]!;
  const b = s[hi]!;
  const t = b.d > a.d ? Math.min(1, Math.max(0, (d - a.d) / (b.d - a.d))) : 0;
  return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
};

/** The curvy stretches of one road: split at long straight runs, trimmed to the bends, small ones dropped. */
export function curvyStretches(line: RoadLine, name: string): CurvyStretch[] {
  const s = resample(line);
  if (s.length < 3) return [];
  const out: CurvyStretch[] = [];
  let first = -1; // first curvy sample of the open stretch
  let lastCurvy = -1;
  const close = () => {
    if (first < 0) return;
    const startD = Math.max(0, s[first]!.d - END_MARGIN_M);
    const endD = Math.min(s[s.length - 1]!.d, s[lastCurvy]!.d + END_MARGIN_M);
    let curvature = 0;
    let curvyM = 0;
    let tightM = 0;
    let unpavedM = 0;
    const clsM = new Map<RoadClassCode, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const p = s[i]!;
      if (p.d < startD || p.d >= endD) continue;
      const len = Math.min(s[i + 1]!.d, endD) - p.d;
      const w = bendWeight(p.r);
      curvature += w * len;
      if (w > 0) curvyM += len;
      if (p.r < 60) tightM += len;
      if (p.unpaved) unpavedM += len;
      clsM.set(p.cls, (clsM.get(p.cls) ?? 0) + len);
    }
    const lengthM = endD - startD;
    if (curvature >= MIN_STRETCH_CURVATURE && lengthM >= MIN_STRETCH_LENGTH_M) {
      const cls = [...clsM].sort((a, b) => b[1] - a[1])[0]![0];
      const points: LatLng[] = [];
      for (let k = 0; k < STRETCH_POINTS; k++) points.push(sampleAt(s, startD + (lengthM * k) / (STRETCH_POINTS - 1)));
      out.push({
        name,
        cls,
        curvature,
        lengthM,
        tightPct: curvyM > 0 ? (100 * tightM) / curvyM : 0,
        unpaved: unpavedM > lengthM / 2,
        points,
      });
    }
    first = -1;
  };
  for (let i = 1; i < s.length - 1; i++) {
    if (bendWeight(s[i]!.r) === 0) {
      if (first >= 0 && s[i]!.d - s[lastCurvy]!.d > MAX_STRAIGHT_RUN_M) close();
      continue;
    }
    if (first < 0) first = i;
    lastCurvy = i;
  }
  close();
  return out;
}

/** Centroid of a closed way's nodes (good enough for a park's marker). */
export function centroid(points: readonly LatLng[]): LatLng | undefined {
  if (!points.length) return undefined;
  let lat = 0;
  let lng = 0;
  for (const p of points) {
    lat += p.lat;
    lng += p.lng;
  }
  return { lat: lat / points.length, lng: lng / points.length };
}
