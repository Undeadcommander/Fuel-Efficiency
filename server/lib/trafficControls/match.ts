/**
 * Matches sanitized OSM control nodes and parent ways to a route polyline
 * by proximity, bearing, direction tags, intersection topology, and clustering.
 */
import { bearingDeg, haversineM, indexAtDistance, pointAtDistance } from '../../../src/shared/geo';
import { CONTROL_CLUSTER_RADIUS_M } from '../../../src/shared/signals';
import type { LatLng, RouteCandidate, RoutePoint, TrafficControl, TrafficControlKind } from '../../../src/shared/types';
import {
  angleDiffDeg,
  CROSS_WALK_MAX_M,
  isControlNode,
  isSignalControlNode,
  MAX_BEARING_DIFF_DEG,
  NON_VEHICULAR_HIGHWAY,
  WAY_TRIM_MARGIN_M,
} from '../osmControlRules';
import { normalizeRef, roadKindAt, shortRoadName } from '../routingShared';
import type { LightOsmFeatures } from '../signalEstimates';
import { segDistM } from './corridor';
import {
  controlOsmFeatures,
  DEG,
  M_PER_DEG,
  MAX_MATCH_DIST_M,
  type OverpassNode,
  type OverpassWay,
} from './types';

// Matching
/** Allow about one lane of disagreement between the provider's path and a shared OSM junction. */
const MAX_JUNCTION_OFFSET_M = 6;
/** Maximum spacing along a road between two parts of an inferred junction. */
const MAX_JUNCTION_SPAN_M = 25;
/** A short connecting road across the median may be missing from the trimmed signal ways. */
const MAX_MEDIAN_GAP_M = 15;
/** Service roads (driveways, parking aisles, frontage lanes) must be this close to count as the route's road. */
const SERVICE_MAX_MATCH_DIST_M = 4;
const MAX_DIR_BEARING_DIFF_DEG = 45;
const START_EXCLUSION_M = 15;
const CLUSTER_RADIUS_M = 35;
const PASS_SEPARATION_M = 40;
const APPROACH_LOOKBACK_M = 30;

// ---------------------------------------------------------------------------
// Matching & classification
// ---------------------------------------------------------------------------

/** Road class rank, lower = more important (used for stop=minor). */
const HIGHWAY_RANK: Record<string, number> = {
  motorway: 1,
  trunk: 2,
  primary: 3,
  secondary: 4,
  tertiary: 5,
  unclassified: 6,
  residential: 7,
  living_street: 8,
  service: 9,
  track: 10,
};
const highwayRank = (way: OverpassWay) => HIGHWAY_RANK[(way.tags?.highway ?? '').replace(/_link$/, '')] ?? 7;

const CARDINAL_DEG: Record<string, number> = {
  n: 0,
  nne: 22.5,
  ne: 45,
  ene: 67.5,
  e: 90,
  ese: 112.5,
  se: 135,
  sse: 157.5,
  s: 180,
  ssw: 202.5,
  sw: 225,
  wsw: 247.5,
  w: 270,
  wnw: 292.5,
  nw: 315,
  nnw: 337.5,
};
const WORD_DIRECTION: Record<string, string> = { north: 'n', south: 's', east: 'e', west: 'w' };

const CONTROL_PRIORITY: Record<TrafficControlKind, number> = {
  signal: 5,
  'all-way-stop': 4,
  'stop-sign': 3,
  yield: 2,
  'pedestrian-signal': 1,
};

/** Difference between a road axis (either travel direction) and a bearing, [0, 90]. */
const axisDiffDeg = (wayBrg: number, brg: number) => Math.min(angleDiffDeg(wayBrg, brg), angleDiffDeg((wayBrg + 180) % 360, brg));

interface ParentWayRef {
  way: OverpassWay;
  index: number;
}

function indexParentWays(nodes: readonly OverpassNode[], ways: readonly OverpassWay[]): Map<number, ParentWayRef[]> {
  const byNode = new Map<number, ParentWayRef[]>();
  const vehicular = ways.filter((w) => {
    const hw = w.tags?.highway;
    return Boolean(hw && !NON_VEHICULAR_HIGHWAY.has(hw) && w.geometry && w.geometry.length >= 2);
  });

  const waysWithoutNodeIds: OverpassWay[] = [];
  for (const way of vehicular) {
    if (Array.isArray(way.nodes) && way.nodes.length === way.geometry!.length) {
      for (let i = 0; i < way.nodes.length; i++) {
        const nid = way.nodes[i];
        let list = byNode.get(nid);
        if (!list) byNode.set(nid, (list = []));
        list.push({ way, index: i });
      }
    } else {
      waysWithoutNodeIds.push(way);
    }
  }

  // Fallback for fixtures or responses that omit `way.nodes`: match by exact vertex proximity.
  if (waysWithoutNodeIds.length > 0) {
    for (const node of nodes) {
      const p: LatLng = { lat: node.lat, lng: node.lon };
      for (const way of waysWithoutNodeIds) {
        const geom = way.geometry!;
        for (let i = 0; i < geom.length; i++) {
          const g = geom[i];
          if (Math.abs(g.lat - p.lat) > 0.00003 || Math.abs(g.lon - p.lng) > 0.00004) continue;
          if (haversineM(p, { lat: g.lat, lng: g.lon }) <= 1.5) {
            let list = byNode.get(node.id);
            if (!list) byNode.set(node.id, (list = []));
            list.push({ way, index: i });
          }
        }
      }
    }
  }

  return byNode;
}

/** Local forward bearing(s) of `way` at vertex `index` (following node order). */
function wayBearingsAt(way: OverpassWay, index: number): number[] {
  const geom = way.geometry!;
  const toLatLng = (g: { lat: number; lon: number }): LatLng => ({ lat: g.lat, lng: g.lon });
  const here = toLatLng(geom[index]);

  let prevIdx = index;
  while (prevIdx > 0 && haversineM(toLatLng(geom[prevIdx]), here) < 10) prevIdx--;

  let nextIdx = index;
  while (nextIdx < geom.length - 1 && haversineM(here, toLatLng(geom[nextIdx])) < 10) nextIdx++;

  // A coincident vertex (duplicated node) has no direction: treat that side as missing.
  if (prevIdx !== index && haversineM(toLatLng(geom[prevIdx]), here) < 0.5) prevIdx = index;
  if (nextIdx !== index && haversineM(here, toLatLng(geom[nextIdx])) < 0.5) nextIdx = index;
  if (prevIdx === index && nextIdx === index) return [];
  if (prevIdx === index) return [bearingDeg(here, toLatLng(geom[nextIdx]))];
  if (nextIdx === index) return [bearingDeg(toLatLng(geom[prevIdx]), here)];

  const inBrg = bearingDeg(toLatLng(geom[prevIdx]), here);
  const outBrg = bearingDeg(here, toLatLng(geom[nextIdx]));
  const tangent = bearingDeg(toLatLng(geom[prevIdx]), toLatLng(geom[nextIdx]));
  return angleDiffDeg(inBrg, outBrg) > 45 ? [tangent, inBrg, outBrg] : [tangent];
}

/** True when vertex `index` is an end of the (non-closed) way. */
function isWayEnd(ref: ParentWayRef): boolean {
  const n = ref.way.geometry!.length;
  const ids = ref.way.nodes;
  if (ids && ids.length > 2 && ids[0] === ids[ids.length - 1]) return false; // closed loop
  return ref.index === 0 || ref.index === n - 1;
}

interface RouteProjection {
  distanceM: number;
  perpDistM: number;
  /** Route segment bearings at this pass, including the incoming segment at a turn. */
  bearings: number[];
  /** A nearby turn just before this point, useful only at a node shared by both roads. */
  turnIn?: number;
}

interface RouteHit {
  distanceM: number;
  perpDistM: number;
  bearing: number;
}

/** Segment index of a route, bucketed by ~110 m cells (built once per matchControls call). */
type RouteGrid = Map<number, number[]>;
const ROUTE_CELL_DEG = 0.001;
const ROUTE_STEP_DEG = 0.0002;
const routeCell = (lat: number, lng: number) => Math.floor(lat / ROUTE_CELL_DEG) * 400_000 + Math.floor(lng / ROUTE_CELL_DEG);

function buildRouteGrid(points: readonly RoutePoint[]): RouteGrid {
  const grid: RouteGrid = new Map();
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dLat = b.lat - a.lat;
    const dLng = b.lng - a.lng;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dLat), Math.abs(dLng)) / ROUTE_STEP_DEG));
    let prev = NaN;
    for (let s = 0; s <= steps; s++) {
      const c = routeCell(a.lat + (dLat * s) / steps, a.lng + (dLng * s) / steps);
      if (c === prev) continue;
      prev = c;
      const list = grid.get(c);
      if (!list) grid.set(c, [i]);
      else if (list[list.length - 1] !== i) list.push(i);
    }
  }
  return grid;
}

/** Finds each distinct pass of `routePoints` within `radiusM` of `p`. */
function projectOntoRoute(p: LatLng, routePoints: readonly RoutePoint[], grid: RouteGrid, radiusM: number): RouteProjection[] {
  if (routePoints.length < 2) return [];
  const cosLat = Math.cos(p.lat * DEG);
  const kx = M_PER_DEG * cosLat;

  const segs = new Set<number>();
  const ci = Math.floor(p.lat / ROUTE_CELL_DEG);
  const cj = Math.floor(p.lng / ROUTE_CELL_DEG);
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      for (const i of grid.get((ci + di) * 400_000 + (cj + dj)) ?? []) segs.add(i);
    }
  }
  if (!segs.size) return [];

  const hits: RouteHit[] = [];
  for (const i of [...segs].sort((x, y) => x - y)) {
    const a = routePoints[i];
    const b = routePoints[i + 1];
    const ax = (a.lng - p.lng) * kx;
    const ay = (a.lat - p.lat) * M_PER_DEG;
    const bx = (b.lng - p.lng) * kx;
    const by = (b.lat - p.lat) * M_PER_DEG;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    // A zero-length segment (duplicated vertex) has no direction: its point is covered by the neighbouring segments,
    // and a made-up bearing of 0 could wrongly accept or reject a control there.
    if (!(len2 > 1e-4)) continue;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const perpDistM = Math.hypot(ax + t * dx, ay + t * dy);
    if (!(perpDistM <= radiusM)) continue;

    const distanceM = a.distanceM + t * (b.distanceM - a.distanceM);
    if (!Number.isFinite(distanceM)) continue;
    const bearing = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
    hits.push({ distanceM, perpDistM, bearing });
  }

  if (!hits.length) return [];

  hits.sort((u, v) => u.distanceM - v.distanceM);
  if (radiusM === MAX_MATCH_DIST_M || hits.length === 1) return groupRouteHits(hits);
  // The wider search for cross streets must never join two direct passes into one. Keep a wider
  // pass only when the route never comes within ordinary matching distance on that pass.
  const direct = hits.filter((h) => h.perpDistM <= MAX_MATCH_DIST_M);
  if (direct.length === hits.length || !direct.length) return groupRouteHits(hits);
  return [...groupRouteHits(direct), ...groupRouteHits(hits).filter((p) => p.perpDistM > MAX_MATCH_DIST_M)];
}

/** Group hits into distinct passes along the route so out-and-back routes match each pass separately. */
function groupRouteHits(hits: RouteHit[]): RouteProjection[] {
  const passes: RouteHit[][] = [];
  for (const h of hits) {
    const cur = passes.at(-1);
    // A tight turnaround can put two opposing passes inside the search circle at once.
    if (cur && h.distanceM - cur.at(-1)!.distanceM <= PASS_SEPARATION_M &&
      !(h.distanceM - cur[0].distanceM > 1 && angleDiffDeg(h.bearing, cur[0].bearing) > 135)) cur.push(h);
    else passes.push([h]);
  }

  return passes.map((group) => {
    let best = group[0];
    for (const h of group) if (h.perpDistM < best.perpDistM) best = h;
    // At a corner, keep both nearly tied bearings. A slightly offset turn is weaker evidence:
    // it must never displace the bearings of a corner the route actually passes through.
    const bearings = [best.bearing];
    let turnIn: number | undefined;
    for (const h of group) {
      const aheadM = best.distanceM - h.distanceM;
      if (Math.abs(h.perpDistM - best.perpDistM) <= 0.5 && Math.abs(aheadM) <= 1) {
        if (!bearings.some((brg) => angleDiffDeg(brg, h.bearing) < 5)) bearings.push(h.bearing);
      } else if (aheadM > 0 && aheadM <= MAX_JUNCTION_OFFSET_M && h.perpDistM <= MAX_JUNCTION_OFFSET_M && axisDiffDeg(h.bearing, best.bearing) >= 45) {
        turnIn = h.bearing;
      }
    }
    return { distanceM: best.distanceM, perpDistM: best.perpDistM, bearings, turnIn };
  });
}

/** Numeric degrees, cardinal abbreviations (N, SSW) and words (south, north-east, northbound). */
function parseBearingValue(token: string): number | undefined {
  if (/^-?\d+(?:\.\d+)?$/.test(token)) {
    const n = Number(token);
    if (Number.isFinite(n)) return ((n % 360) + 360) % 360;
  }
  let t = token.replace(/[\s_-]/g, '').replace(/bound$/, '');
  for (const [word, abbr] of Object.entries(WORD_DIRECTION)) t = t.split(word).join(abbr);
  return CARDINAL_DEG[t];
}

const directionTokens = (rawTag: string | undefined) =>
  (rawTag ?? '')
    .toLowerCase()
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

function directionMatches(rawTag: string | undefined, travelAlongWay: 'forward' | 'backward', routeBearing: number): boolean {
  const tokens = directionTokens(rawTag);
  if (!tokens.length) return true;
  for (const t of tokens) {
    if (t === 'both' || t === 'all') return true;
    if (t === 'forward' && travelAlongWay === 'forward') return true;
    if (t === 'backward' && travelAlongWay === 'backward') return true;
    const deg = parseBearingValue(t);
    if (deg !== undefined && angleDiffDeg(deg, routeBearing) <= MAX_DIR_BEARING_DIFF_DEG) return true;
  }
  return false;
}

/** A compass/degree direction token that points along `routeBearing` (ties a control to the route's approach). */
function bearingTagMatches(rawTag: string | undefined, routeBearing: number): boolean {
  return directionTokens(rawTag).some((t) => {
    const deg = parseBearingValue(t);
    return deg !== undefined && angleDiffDeg(deg, routeBearing) <= MAX_DIR_BEARING_DIFF_DEG;
  });
}

function onewayAllows(way: OverpassWay, travelAlongWay: 'forward' | 'backward'): boolean {
  const ow = way.tags?.oneway?.trim().toLowerCase();
  if (ow === 'yes' || ow === 'true' || ow === '1') return travelAlongWay === 'forward';
  if (ow === '-1' || ow === 'reverse') return travelAlongWay === 'backward';
  const junction = way.tags?.junction;
  if (ow !== 'no' && (junction === 'roundabout' || junction === 'circular')) return travelAlongWay === 'forward';
  return true;
}

function wayDisplayName(way: OverpassWay): string | undefined {
  const name = way.tags?.name?.trim();
  if (name) return shortRoadName(name);
  const ref = way.tags?.ref?.trim();
  if (ref) return normalizeRef(ref);
  return undefined;
}

function classifyControl(tags: Record<string, string>, hasCrossingWay: boolean): TrafficControlKind | undefined {
  if (tags.highway === 'stop') return tags.stop === 'all' ? 'all-way-stop' : 'stop-sign';
  if (tags.highway === 'give_way') return 'yield';
  if (isSignalControlNode(tags)) {
    const pedTagged =
      tags.highway === 'crossing' ||
      tags.crossing === 'traffic_signals' ||
      tags['crossing:signals'] === 'yes' ||
      tags.traffic_signals === 'pedestrian_crossing';
    if (pedTagged && !hasCrossingWay) return 'pedestrian-signal';
    return 'signal';
  }
  return undefined;
}

const isServiceWay = (way: OverpassWay) => way.tags?.highway === 'service';

/** Route bearing over the last ~30 m before `distanceM` (the approach direction). */
function approachBearing(points: RoutePoint[], distanceM: number, fallback: number): number {
  if (distanceM < 10) return fallback;
  const a = pointAtDistance(points, Math.max(0, distanceM - APPROACH_LOOKBACK_M));
  const b = pointAtDistance(points, distanceM);
  return haversineM(a, b) >= 5 ? bearingDeg(a, b) : fallback;
}

/**
 * A two-way stop or yield on an intersection node (shared with a crossing road)
 * says nothing about WHICH approach must stop. Attribute it to the route only
 * when (1) a compass/degree direction tag points along the route's approach,
 * (2) `stop=minor` and the route's road is the lower class, or (3) the route's
 * road ends at the node (T-junction stem) while a crossing road runs through.
 * A route that runs straight through, including past a crossing street that
 * terminates there, is not stopped by it.
 */
function priorityControlAppliesToRoute(
  tags: Record<string, string>,
  dirTag: string | undefined,
  approachBrg: number,
  parents: ReadonlyArray<{ ref: ParentWayRef; bearings: number[] }>,
): boolean {
  let approach: { ref: ParentWayRef; bearings: number[] } | undefined;
  let bestDiff = Infinity;
  for (const pb of parents) {
    for (const b of pb.bearings) {
      const d = axisDiffDeg(b, approachBrg);
      if (d <= MAX_BEARING_DIFF_DEG && d < bestDiff) {
        bestDiff = d;
        approach = pb;
      }
    }
  }
  if (!approach) return false;
  const approachWay = approach.ref.way;
  const crossing = parents.filter(
    (pb) => pb.ref.way.id !== approachWay.id && pb.bearings.length > 0 && pb.bearings.every((b) => axisDiffDeg(b, approachBrg) > MAX_BEARING_DIFF_DEG),
  );
  if (!crossing.length) return true; // not an intersection along our approach
  if (bearingTagMatches(dirTag, approachBrg)) return true;
  if (tags.stop === 'minor') return highwayRank(approachWay) > Math.max(...crossing.map((c) => highwayRank(c.ref.way)));
  const continues = parents.some(
    (pb) => pb.ref.way.id !== approachWay.id && pb.bearings.length > 0 && !crossing.includes(pb),
  );
  const approachEnds = isWayEnd(approach.ref) && !continues;
  // The crossing road runs through: one way with the node mid-way, or two pieces meeting here.
  const crossThrough = crossing.length >= 2 || crossing.some((c) => !isWayEnd(c.ref));
  return approachEnds && crossThrough;
}

const isPriorityControlKind = (kind: TrafficControlKind) =>
  kind === 'stop-sign' || kind === 'all-way-stop' || kind === 'yield';

function wayOutBearing(way: OverpassWay, index: number, step: 1 | -1, fallback: number): number {
  const geom = way.geometry!;
  const here = { lat: geom[index].lat, lng: geom[index].lon };
  let ahead = index;
  while (true) {
    const next = ahead + step;
    if (next < 0 || next >= geom.length) break;
    ahead = next;
    if (haversineM(here, { lat: geom[ahead].lat, lng: geom[ahead].lon }) >= 10) break;
  }
  const end = { lat: geom[ahead].lat, lng: geom[ahead].lon };
  return haversineM(here, end) >= 1 ? bearingDeg(here, end) : fallback;
}

function wayApproachBearing(way: OverpassWay, index: number, step: 1 | -1, fallback: number): number {
  const geom = way.geometry!;
  const here = { lat: geom[index].lat, lng: geom[index].lon };
  let back = index;
  while (true) {
    const prev = back - step;
    if (prev < 0 || prev >= geom.length) break;
    back = prev;
    if (haversineM({ lat: geom[back].lat, lng: geom[back].lon }, here) >= 10) break;
  }
  const start = { lat: geom[back].lat, lng: geom[back].lon };
  return haversineM(start, here) >= 1 ? bearingDeg(start, here) : fallback;
}

/**
 * Walks forward along the route's own way up to CROSS_WALK_MAX_M in the direction
 * of travel to find the first junction shared with a crossing vehicular way (> 35°),
 * returning its shortened name or normalized ref.
 */
function findForwardCrossStreet(
  startWay: OverpassWay,
  startIndex: number,
  travelAlongWay: 'forward' | 'backward',
  initialBrg: number,
  waysByNode: Map<number, ParentWayRef[]>,
): string | undefined {
  let way = startWay;
  let idx = startIndex;
  let step: 1 | -1 = travelAlongWay === 'forward' ? 1 : -1;
  let walkedM = 0;
  let brg = initialBrg;
  const visitedWays = new Set<number>([way.id]);
  const ownName = wayDisplayName(startWay);
  let serviceFallback: string | undefined;

  while (walkedM <= CROSS_WALK_MAX_M) {
    const nodes = way.nodes;
    const geom = way.geometry;
    if (!nodes || !geom || nodes.length !== geom.length) break;

    const nextIdx = idx + step;
    if (nextIdx < 0 || nextIdx >= nodes.length) {
      const refs = waysByNode.get(nodes[idx]) ?? [];
      let continued = false;
      for (const ref of refs) {
        if (visitedWays.has(ref.way.id)) continue;
        const nNodes = ref.way.nodes;
        const nGeom = ref.way.geometry;
        if (!nNodes || !nGeom || nNodes.length !== nGeom.length) continue;
        for (const candStep of [1, -1] as const) {
          if (candStep === 1 && ref.index >= nNodes.length - 1) continue;
          if (candStep === -1 && ref.index <= 0) continue;
          const travel = candStep === 1 ? 'forward' : 'backward';
          if (!onewayAllows(ref.way, travel)) continue;
          const outBrg = wayOutBearing(ref.way, ref.index, candStep, brg);
          if (angleDiffDeg(outBrg, brg) <= MAX_BEARING_DIFF_DEG) {
            way = ref.way;
            idx = ref.index;
            step = candStep;
            visitedWays.add(way.id);
            continued = true;
            break;
          }
        }
        if (continued) break;
      }
      if (!continued) break;
      continue;
    }

    const segM = haversineM({ lat: geom[idx].lat, lng: geom[idx].lon }, { lat: geom[nextIdx].lat, lng: geom[nextIdx].lon });
    walkedM += segM;
    if (walkedM > CROSS_WALK_MAX_M) break;
    idx = nextIdx;
    brg = wayApproachBearing(way, idx, step, brg);

    const refs = waysByNode.get(nodes[idx]) ?? [];
    const crossing: Array<{ way: OverpassWay; name: string }> = [];
    for (const ref of refs) {
      if (ref.way.id === way.id || visitedWays.has(ref.way.id)) continue;
      const wBrgs = wayBearingsAt(ref.way, ref.index);
      if (!wBrgs.length || !wBrgs.every((wBrg) => axisDiffDeg(wBrg, brg) > MAX_BEARING_DIFF_DEG)) continue;
      const name = wayDisplayName(ref.way);
      // A bend or split of the street we're on is not a cross street.
      if (name && name !== ownName && name !== wayDisplayName(way)) crossing.push({ way: ref.way, name });
    }
    const nonService = crossing.find((c) => !isServiceWay(c.way));
    if (nonService) return nonService.name;
    // A driveway or parking aisle: keep walking for a real street, remember it in case there is none.
    serviceFallback ??= crossing[0]?.name;

    if (way.id === startWay.id && idx === startIndex) break;
  }

  return serviceFallback;
}

const isPositiveNumber = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const isOnewayWay = (way: OverpassWay): boolean => {
  const ow = way.tags?.oneway?.trim().toLowerCase();
  if (ow === 'yes' || ow === 'true' || ow === '1' || ow === '-1' || ow === 'reverse') return true;
  const junction = way.tags?.junction;
  return ow !== 'no' && (junction === 'roundabout' || junction === 'circular');
};

function parseApproachLanes(way: OverpassWay, travelAlongWay: 'forward' | 'backward'): number | undefined {
  const tags = way.tags;
  if (!tags) return undefined;
  const dirKey = travelAlongWay === 'forward' ? 'lanes:forward' : 'lanes:backward';
  const dir = isPositiveNumber(tags[dirKey]);
  if (dir !== undefined) return dir;
  const total = isPositiveNumber(tags.lanes);
  if (total === undefined) return undefined;
  return isOnewayWay(way) ? total : Math.max(1, total / 2);
}

function parseCrossApproachLanes(way: OverpassWay): number | undefined {
  const tags = way.tags;
  if (!tags) return undefined;
  const fwd = isPositiveNumber(tags['lanes:forward']);
  const bwd = isPositiveNumber(tags['lanes:backward']);
  if (fwd !== undefined || bwd !== undefined) return Math.max(fwd ?? 0, bwd ?? 0);
  const total = isPositiveNumber(tags.lanes);
  if (total === undefined) return undefined;
  return isOnewayWay(way) ? total : Math.max(1, total / 2);
}

function parseTurnLanes(way: OverpassWay, travelAlongWay: 'forward' | 'backward'): string | undefined {
  const tags = way.tags;
  if (!tags) return undefined;
  return (travelAlongWay === 'forward' ? tags['turn:lanes:forward'] : tags['turn:lanes:backward']) ?? tags['turn:lanes'];
}

function parseMaxspeedMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph)?$/i);
  if (!m) return undefined;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v <= 0) return undefined;
  const unit = (m[2] ?? '').toLowerCase();
  return unit === 'mph' ? v * 0.44704 : v / 3.6;
}

function computeLegCount(parentBearings: ReadonlyArray<{ ref: ParentWayRef }>): number | undefined {
  const reps: number[] = [];
  const pushBearing = (b: number) => {
    if (!reps.some((r) => angleDiffDeg(r, b) <= 25)) reps.push(b);
  };
  for (const { ref } of parentBearings) {
    const geom = ref.way.geometry;
    if (!geom || geom.length < 2) continue;
    const here: LatLng = { lat: geom[ref.index].lat, lng: geom[ref.index].lon };
    if (ref.index > 0) {
      let back = ref.index - 1;
      while (back > 0 && haversineM(here, { lat: geom[back].lat, lng: geom[back].lon }) < 5) back--;
      const prev: LatLng = { lat: geom[back].lat, lng: geom[back].lon };
      if (haversineM(here, prev) >= 1) pushBearing(bearingDeg(here, prev));
    }
    if (ref.index < geom.length - 1) {
      let ahead = ref.index + 1;
      while (ahead < geom.length - 1 && haversineM(here, { lat: geom[ahead].lat, lng: geom[ahead].lon }) < 5) ahead++;
      const next: LatLng = { lat: geom[ahead].lat, lng: geom[ahead].lon };
      if (haversineM(here, next) >= 1) pushBearing(bearingDeg(here, next));
    }
  }
  return reps.length >= 2 ? reps.length : undefined;
}

function mergeLightFeatures(primary: LightOsmFeatures | undefined, secondary: LightOsmFeatures | undefined): LightOsmFeatures | undefined {
  if (!primary) return secondary;
  if (!secondary) return primary;
  const rankOf = (hw: string | undefined) => (hw ? (HIGHWAY_RANK[hw.replace(/_link$/, '')] ?? 7) : 99);
  const pickSecondaryCross = rankOf(secondary.crossHighway) < rankOf(primary.crossHighway);
  const legCount = Math.max(primary.legCount ?? 0, secondary.legCount ?? 0);
  return {
    routeHighway: primary.routeHighway ?? secondary.routeHighway,
    routeLanes: primary.routeLanes ?? secondary.routeLanes,
    routeTurnLanes: primary.routeTurnLanes ?? secondary.routeTurnLanes,
    routeMaxspeedMs: primary.routeMaxspeedMs ?? secondary.routeMaxspeedMs,
    crossHighway: pickSecondaryCross ? secondary.crossHighway : primary.crossHighway,
    crossLanes: pickSecondaryCross ? secondary.crossLanes : (primary.crossLanes ?? secondary.crossLanes),
    ...(legCount >= 2 ? { legCount } : {}),
  };
}

interface Alignment {
  way: OverpassWay;
  nodeIndex: number;
  hasNext: boolean;
  routeBrg: number;
  travelAlongWay: 'forward' | 'backward';
  diff: number;
}

interface ControlMatch {
  control: TrafficControl;
  features?: LightOsmFeatures;
  /** Crossing road at a vehicle light connected to this walk along the driver's approach. */
  junction?: OverpassWay;
}

interface CrossSignal {
  way: OverpassWay;
  distanceM: number;
  bearing: number;
  side: number;
  /** A vertex on the route, where this arm either ends, connects to the route, or continues. */
  junction?: 'end' | 'shared' | 'through';
  /** Signed distance from an approach endpoint to the route. Positive when it stops short. */
  endGapM?: number;
}

const vertex = (way: OverpassWay, i: number): LatLng => {
  const p = way.geometry![i];
  return { lat: p.lat, lng: p.lon };
};

/** Just before a merge a ramp and the through road can share a bearing. Check the approach farther back. */
function followsRamp(
  points: RoutePoint[],
  distanceM: number,
  { way, nodeIndex, travelAlongWay }: Alignment,
): boolean {
  const step = travelAlongWay === 'forward' ? -1 : 1;
  const back = Math.min(distanceM, APPROACH_LOOKBACK_M);
  let p = vertex(way, nodeIndex);
  let d = 0;
  for (let i = nodeIndex + step; i >= 0 && i < way.geometry!.length && d < back; i += step) {
    const q = vertex(way, i);
    const length = haversineM(p, q);
    if (length < 0.01) continue;
    const t = Math.min(1, (back - d) / length);
    p = { lat: p.lat + t * (q.lat - p.lat), lng: p.lng + t * (q.lng - p.lng) };
    d += t * length;
  }
  return haversineM(p, pointAtDistance(points, distanceM - d)) <= MAX_MATCH_DIST_M;
}

function isGradeSeparated(way: OverpassWay): boolean {
  const { bridge, tunnel, layer } = way.tags ?? {};
  return (!!bridge && bridge !== 'no') || (!!tunnel && tunnel !== 'no') || (!!layer && layer !== '0');
}

function isJunctionRoad(way: OverpassWay): boolean {
  return /^(trunk|primary|secondary|tertiary|unclassified|residential)$/.test(way.tags?.highway ?? '') &&
    !way.tags?.junction && !isGradeSeparated(way);
}

/** A vehicle signal can also mark a crossing. A pedestrian-only light cannot confirm another approach. */
function isVehicleSignal(tags: OverpassNode['tags']): tags is Record<string, string> {
  return tags?.highway === 'traffic_signals' && tags.traffic_signals !== 'pedestrian_crossing' && isSignalControlNode(tags);
}

/** A divided road can change names at the junction (Library Ave becomes Capitol Trl on DE 72). */
function sameRoad(a: OverpassWay, b: OverpassWay): boolean {
  if (a.id === b.id || (a.tags?.name && a.tags.name === b.tags?.name)) return true;
  const refs = b.tags?.ref?.split(';').map((s) => s.trim());
  return !!a.tags?.ref?.split(';').some((s) => s.trim() && refs?.includes(s.trim()));
}

/** Only an inward-facing signal can be half of a pair across a through route. */
function crossSignal(
  { way, index }: ParentWayRef,
  pass: RouteProjection,
  points: RoutePoint[],
  dirTag: string | undefined,
  waysByNode: Map<number, ParentWayRef[]>,
): CrossSignal | undefined {
  const { distanceM, perpDistM } = pass;
  if (perpDistM < 2 || !isJunctionRoad(way) || (!isOnewayWay(way) && !dirTag)) return;
  const at = pointAtDistance(points, distanceM);
  const before = pointAtDistance(points, distanceM - MAX_JUNCTION_SPAN_M);
  const after = pointAtDistance(points, distanceM + MAX_JUNCTION_SPAN_M);
  // A route that only comes up to the corner or takes a slip lane need not go through the lights.
  if (haversineM(at, after) < MAX_MATCH_DIST_M || angleDiffDeg(bearingDeg(before, at), bearingDeg(at, after)) > 30) return;
  const p = vertex(way, index);
  const towardRoute = bearingDeg(p, at);
  const routeBearing = bearingDeg(before, after);
  const side = Math.sign(Math.sin((towardRoute - routeBearing) * DEG));
  for (const step of [1, -1] as const) {
    const travel = step === 1 ? 'forward' : 'backward';
    if (!onewayAllows(way, travel)) continue;
    const bearing = wayOutBearing(way, index, step, NaN);
    if (!(angleDiffDeg(bearing, towardRoute) <= MAX_BEARING_DIFF_DEG) || !directionMatches(dirTag, travel, bearing)) continue;
    if (!isOnewayWay(way) && directionMatches(dirTag, step === 1 ? 'backward' : 'forward', (bearing + 180) % 360)) continue;
    let reaches = false;
    let endGapM: number | undefined;
    let junction: CrossSignal['junction'];
    for (let i = index + step; i >= 0 && i < way.geometry!.length; i += step) {
      const q = vertex(way, i);
      const prev = vertex(way, i - step);
      const gap = segDistM(at.lat, at.lng, [prev.lat, prev.lng, q.lat, q.lng], 0);
      if (gap <= MAX_MEDIAN_GAP_M && gap < perpDistM) reaches = true;
      // Trimming keeps the first vertex beyond the margin. Its segment is useful, its apparent
      // endpoint is not evidence of a junction. A continuous way can have a shared vertex instead.
      const trimmed = haversineM(p, q) >= WAY_TRIM_MARGIN_M;
      const end = !trimmed && isWayEnd({ way, index: i });
      const peers = way.nodes && waysByNode.get(way.nodes[i]);
      if (end) {
        // The section between the abutments, rather than its approaches, carries the bridge tag.
        if (peers?.some((r) => isGradeSeparated(r.way) && wayBearingsAt(r.way, r.index).some((b) =>
          axisDiffDeg(b, bearing) <= MAX_BEARING_DIFF_DEG))) return;
        const toward = Math.sin((bearingDeg(q, at) - routeBearing) * DEG) * side;
        endGapM = toward * haversineM(q, at);
      }
      if (haversineM(q, at) <= MAX_JUNCTION_OFFSET_M) {
        reaches = true;
        if (peers?.some((r) => r.way.id !== way.id && isJunctionRoad(r.way) &&
          wayBearingsAt(r.way, r.index).some((b) => axisDiffDeg(b, routeBearing) <= MAX_BEARING_DIFF_DEG))) {
          junction = 'shared';
          break;
        }
        junction = end ? 'end' : 'through';
      }
      if (trimmed) break;
    }
    if (reaches) return { way, distanceM, bearing, side, junction, endGapM };
  }
}

function opposingJunctionArms(a: CrossSignal, b: CrossSignal): boolean {
  if (a.side === b.side || angleDiffDeg(a.bearing, b.bearing) < 150 || !sameRoad(a.way, b.way)) return false;
  if (a.junction === 'shared' || b.junction === 'shared') return true;
  if (a.way.id === b.way.id) return false;
  // Use the total gap so a lane offset cannot hide a missing bridge span. A numbered road
  // changing names across a median gives independent evidence of a junction.
  if (a.endGapM !== undefined && b.endGapM !== undefined && a.endGapM + b.endGapM > MAX_JUNCTION_OFFSET_M) {
    if (!a.way.tags?.name || !b.way.tags?.name || a.way.tags.name === b.way.tags.name) return false;
  }
  if (a.junction === 'end' || b.junction === 'end') return true;
  return !!a.junction && !!b.junction && isOnewayWay(a.way) && isOnewayWay(b.way);
}

/** Look along an actual crossing road, including any shape vertices in the median of a divided road. */
function signalAcrossJunction(
  { way: approach, routeBrg }: Alignment, at: LatLng, cross: ParentWayRef,
  nodes: Map<number, OverpassNode>, waysByNode: Map<number, ParentWayRef[]>,
): boolean {
  const { way, index } = cross;
  if (!way.nodes) return false;
  const junction = vertex(way, index);
  for (const step of [1, -1] as const) {
    let span = 0;
    for (let i = index + step; i >= 0 && i < way.nodes.length; i += step) {
      const p = vertex(way, i);
      span += haversineM(vertex(way, i - step), p);
      if (span > MAX_JUNCTION_SPAN_M) break;
      const tags = nodes.get(way.nodes[i])?.tags;
      if (!isVehicleSignal(tags) || haversineM(p, at) > WAY_TRIM_MARGIN_M) continue;
      const dir = tags['traffic_signals:direction'] ?? tags.direction;
      const travel = step === 1 ? 'backward' : 'forward';
      if (span <= MAX_MATCH_DIST_M && onewayAllows(way, travel) && directionMatches(dir, travel, bearingDeg(p, junction))) return true;
      // A junction light on the opposite carriageway can govern both directions. The median
      // road itself may be one-way in either direction. An explicit facing must still be obeyed.
      if (dir || !isOnewayWay(approach)) continue;
      if (waysByNode.get(way.nodes[i])?.some((r) => isJunctionRoad(r.way) && isOnewayWay(r.way) && sameRoad(approach, r.way) &&
        wayBearingsAt(r.way, r.index).some((b) => axisDiffDeg(b, routeBrg) <= MAX_BEARING_DIFF_DEG &&
          !onewayAllows(r.way, angleDiffDeg(b, routeBrg) < 90 ? 'forward' : 'backward')))) return true;
    }
  }
  return false;
}

/** A sharp turn inside wide lanes can cut diagonally across the corner of the mapped centerlines. */
function turnsAtJunction(points: RoutePoint[], fromM: number, toM: number, junction: LatLng): boolean {
  const start = Math.max(1, indexAtDistance(points, Math.min(fromM, toM)));
  const end = Math.min(points.length - 2, indexAtDistance(points, Math.max(fromM, toM)));
  for (let i = start; i <= end; i++) {
    const p = points[i];
    if (p.distanceM < Math.min(fromM, toM) || haversineM(junction, p) > Math.SQRT2 * MAX_MATCH_DIST_M) continue;
    if (axisDiffDeg(bearingDeg(points[i - 1], p), bearingDeg(p, points[i + 1])) >= 45) return true;
  }
  return false;
}

/**
 * Follow the driver's road from a signalized crosswalk to a shared junction. This also works on a
 * turn. A separate slip lane can get close to both crosswalks while missing the junction entirely.
 */
function crosswalkJunction(
  alignment: Alignment, pass: RouteProjection, points: RoutePoint[],
  nodes: Map<number, OverpassNode>, waysByNode: Map<number, ParentWayRef[]>,
): OverpassWay | 'bypass' | undefined {
  const { way, nodeIndex, travelAlongWay, routeBrg } = alignment;
  if (!way.nodes || way.nodes.length !== way.geometry!.length || !isJunctionRoad(way)) return;
  for (const sign of [1, -1]) {
    const step = travelAlongWay === 'forward' ? sign : -sign;
    let d = 0;
    for (let i = nodeIndex + step; i >= 0 && i < way.nodes.length; i += step) {
      const junction = vertex(way, i);
      d += haversineM(vertex(way, i - step), junction);
      const routeM = pass.distanceM + sign * d;
      if (d > MAX_JUNCTION_SPAN_M || routeM < 0 || routeM > points.at(-1)!.distanceM) break;
      const tags = nodes.get(way.nodes[i])?.tags;
      const at = pointAtDistance(points, routeM);
      const onRoute = haversineM(junction, at) <= MAX_MATCH_DIST_M || turnsAtJunction(points, pass.distanceM, routeM, junction);
      if (!onRoute && isVehicleSignal(tags) && pass.perpDistM > MAX_JUNCTION_OFFSET_M) return 'bypass';
      if (!onRoute) continue;
      const roads = waysByNode.get(way.nodes[i])?.filter((r) => r.way.id !== way.id && isJunctionRoad(r.way) &&
        wayBearingsAt(r.way, r.index).some((b) => axisDiffDeg(b, routeBrg) >= 50));
      if (!roads?.length) continue;
      // Never follow the old road past a junction the driver has already turned at.
      if (sign < 0) break;
      for (const cross of roads) {
        if (isVehicleSignal(tags) && directionMatches(tags['traffic_signals:direction'] ?? tags.direction, travelAlongWay, routeBrg)) return cross.way;
        if (signalAcrossJunction(alignment, at, cross, nodes, waysByNode)) return cross.way;
      }
      break;
    }
  }
}

function crossFeatures(way: OverpassWay): LightOsmFeatures {
  return { crossHighway: way.tags?.highway, crossLanes: parseCrossApproachLanes(way) };
}

/** Direct vehicle controls take precedence. A yield at a different junction need not hide the light. */
function hasDirectControl(matches: ControlMatch[], first: number, d: number): boolean {
  for (let j = first; j < matches.length && matches[j].control.distanceM <= d + CONTROL_CLUSTER_RADIUS_M; j++) {
    const c = matches[j].control;
    if (c.kind === 'pedestrian-signal') continue;
    if (c.kind !== 'yield' || Math.abs(c.distanceM - d) <= CLUSTER_RADIUS_M) return true;
  }
  return false;
}

function recoverJunctionSignals(points: RoutePoint[], matches: ControlMatch[], signals: CrossSignal[], startLightM: number): void {
  if (!signals.length && !matches.some((m) => m.junction)) return;
  matches.sort((a, b) => a.control.distanceM - b.control.distanceM);
  let first = 0;
  for (const walk of matches) {
    const d = walk.control.distanceM;
    if (!walk.junction || d - startLightM <= CONTROL_CLUSTER_RADIUS_M) continue;
    while (matches[first].control.distanceM < d - CONTROL_CLUSTER_RADIUS_M) first++;
    if (hasDirectControl(matches, first, d)) continue;
    // Keep the driver's actual stop line, settings key and approach attributes.
    walk.control.kind = 'signal';
    walk.control.crossStreet = wayDisplayName(walk.junction);
    walk.features = mergeLightFeatures(walk.features, crossFeatures(walk.junction));
  }

  // Pair only opposing inward-facing arms on the same road. A single continuous way needs a
  // shared junction vertex. Two separate carriageways can also confirm each other's geometry.
  signals.sort((a, b) => a.distanceM - b.distanceM || a.way.id - b.way.id);
  const recovered: ControlMatch[] = [];
  first = 0;
  for (let i = 0; i < signals.length; i++) {
    const a = signals[i];
    const d = a.distanceM;
    if (d - (recovered.at(-1)?.control.distanceM ?? startLightM) <= CONTROL_CLUSTER_RADIUS_M) continue;
    while (first < matches.length && matches[first].control.distanceM < d - CONTROL_CLUSTER_RADIUS_M) first++;
    if (hasDirectControl(matches, first, d)) continue;
    for (let j = i + 1; j < signals.length && signals[j].distanceM - d <= MAX_JUNCTION_SPAN_M; j++) {
      const b = signals[j];
      if (!opposingJunctionArms(a, b)) continue;
      const { lat, lng } = pointAtDistance(points, d);
      const crossStreet = wayDisplayName(a.way.tags?.name || !b.way.tags?.name ? a.way : b.way);
      const [major, minor] = highwayRank(a.way) <= highwayRank(b.way) ? [a.way, b.way] : [b.way, a.way];
      const features = mergeLightFeatures(crossFeatures(major), crossFeatures(minor))!;
      if (highwayRank(major) === highwayRank(minor)) {
        features.crossLanes = Math.max(parseCrossApproachLanes(major) ?? 0, parseCrossApproachLanes(minor) ?? 0) || undefined;
      }
      recovered.push({ control: { lat, lng, distanceM: d, kind: 'signal', ...(crossStreet && { crossStreet }) }, features });
      break;
    }
  }
  for (const m of recovered) matches.push(m);
}

/**
 * Matches raw Overpass nodes and parent ways to a route candidate.
 * Pure function exported for unit tests.
 */
export function matchControls(
  route: Pick<RouteCandidate, 'points' | 'roadSections'>,
  nodes: readonly OverpassNode[],
  ways: readonly OverpassWay[],
): TrafficControl[] {
  if (route.points.length < 2 || !nodes.length) return [];

  const grid = buildRouteGrid(route.points);
  const waysByNode = indexParentWays(nodes, ways);
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const rawMatches: ControlMatch[] = [];
  const crossSignals: CrossSignal[] = [];
  let startLightM = -Infinity;
  // One malformed control (or a corner case in the geometry code) skips only that control. When most of them fail,
  // the problem is systematic: rethrow so the caller reports "unknown" instead of a misleading "no controls".
  let attempted = 0;
  let errors = 0;
  let firstError: unknown;

  for (const node of nodes) {
    attempted++;
    try {
      matchNode(node);
    } catch (err) {
      errors++;
      firstError ??= err;
    }
  }
  if (errors > 0 && errors * 2 >= attempted) throw firstError;

  function matchNode(node: OverpassNode): void {
    const tags = node.tags;
    if (!isControlNode(tags)) return;
    const parentRefs = waysByNode.get(node.id);
    if (!parentRefs?.length) return;

    const vehicleSignal = isVehicleSignal(tags);
    const passes = projectOntoRoute({ lat: node.lat, lng: node.lon }, route.points, grid, vehicleSignal ? WAY_TRIM_MARGIN_M : MAX_MATCH_DIST_M);
    if (!passes.length) return;

    const parentBearings = parentRefs.map((ref) => ({
      ref,
      way: ref.way,
      bearings: wayBearingsAt(ref.way, ref.index),
    }));

    for (const pass of passes) {
      const atStart = pass.distanceM < START_EXCLUSION_M;
      if (atStart && !vehicleSignal) continue;
      if (roadKindAt(route.roadSections, pass.distanceM) === 'motorway') continue;

      const inTunnel = () => route.roadSections.some((s) => s.kind === 'tunnel' && s.startDistanceM <= pass.distanceM && pass.distanceM <= s.endDistanceM);
      if (vehicleSignal && !atStart && parentBearings.every((pb) =>
        pb.bearings.length && pb.bearings.every((b) => pass.bearings.every((r) => axisDiffDeg(b, r) >= 50)))) {
        if (inTunnel()) continue;
        for (const pb of parentBearings) {
          const arm = crossSignal(pb.ref, pass, route.points, tags['traffic_signals:direction'] ?? tags.direction, waysByNode);
          if (arm) crossSignals.push(arm);
        }
        continue;
      }
      if (pass.perpDistM > MAX_MATCH_DIST_M) continue;

      // A driveway / parking aisle / frontage lane next to the route is not the route's road unless the node is right on it.
      const eligible = pass.perpDistM > SERVICE_MAX_MATCH_DIST_M ? parentBearings.filter((pb) => !isServiceWay(pb.way)) : parentBearings;

      let bestAlign: Alignment | undefined;
      let wrongWay = false;

      const alignWith = (bearings: readonly number[]): void => {
        for (const routeBrg of bearings) {
          for (const pb of eligible) {
            for (const wBrg of pb.bearings) {
              const diffFwd = angleDiffDeg(wBrg, routeBrg);
              const diffBwd = angleDiffDeg((wBrg + 180) % 360, routeBrg);
              const diff = Math.min(diffFwd, diffBwd);
              if (diff > MAX_BEARING_DIFF_DEG) continue;
              const travelAlongWay = diffFwd <= diffBwd ? 'forward' : 'backward';
              if (!onewayAllows(pb.way, travelAlongWay)) {
                wrongWay = true;
                continue;
              }
              const hasNext =
                travelAlongWay === 'forward' ? pb.ref.index < pb.way.geometry!.length - 1 : pb.ref.index > 0;
              if (
                !bestAlign ||
                (Math.abs(diff - bestAlign.diff) < 1
                  ? (hasNext && !bestAlign.hasNext) || (hasNext === bestAlign.hasNext && diff < bestAlign.diff)
                  : diff < bestAlign.diff)
              ) {
                bestAlign = { way: pb.way, nodeIndex: pb.ref.index, hasNext, routeBrg, travelAlongWay, diff };
              }
            }
          }
        }
      };

      // At a corner vertex the pass carries both the incoming and the outgoing route bearing. The road the driver
      // is ON when reaching the control is the approach road, so align with the incoming bearing first; the
      // departure bearing is only a fallback (e.g. no parent way lines up with the approach).
      if (pass.bearings.length > 1) {
        const incoming = approachBearing(route.points, pass.distanceM, pass.bearings[0]);
        const preferred = pass.bearings.reduce((a, b) => (angleDiffDeg(b, incoming) < angleDiffDeg(a, incoming) ? b : a));
        alignWith([preferred]);
        // A light on a parallel one-way road behind this turn is not a departure light.
        if (!bestAlign && wrongWay && pass.perpDistM > MAX_JUNCTION_OFFSET_M) continue;
      } else if (pass.turnIn !== undefined && eligible.length > 1 &&
        eligible.some((pb) => pb.bearings.some((b) => axisDiffDeg(b, pass.bearings[0]) <= MAX_BEARING_DIFF_DEG))) {
        // Only use a shifted turn at a shared node. A slip lane can pass close to the
        // straight road's stop line without ever reaching that light.
        alignWith([pass.turnIn]);
        // A passing two-way street a few metres past the corner need not be the approach.
        if (bestAlign?.hasNext && !isOnewayWay(bestAlign.way)) bestAlign = undefined;
      }
      if (!bestAlign) alignWith(pass.bearings);

      if (!bestAlign) continue;

      const isSig = isSignalControlNode(tags!);
      const dirTag = isSig
        ? tags!['traffic_signals:direction'] ?? tags!.direction
        : tags!.direction ?? tags!['stop:direction'] ?? tags!['traffic_signals:direction'];
      if (!directionMatches(dirTag, bestAlign.travelAlongWay, bestAlign.routeBrg)) continue;
      if (atStart) {
        // An actual stop line at departure also rules out inferring the same light farther ahead.
        startLightM = Math.max(startLightM, pass.distanceM);
        continue;
      }

      // Any vehicular parent way whose bearing is NOT along the matched route bearing is a crossing street.
      const crossingWays = parentBearings.filter((pb) => {
        if (pb.way.id === bestAlign!.way.id || !pb.bearings.length) return false;
        return pb.bearings.every((wBrg) => axisDiffDeg(wBrg, bestAlign!.routeBrg) > MAX_BEARING_DIFF_DEG);
      });

      const kind = classifyControl(tags!, crossingWays.length > 0);
      if (!kind) continue;
      const junction = kind === 'pedestrian-signal' && !inTunnel()
        ? crosswalkJunction(bestAlign, pass, route.points, nodesById, waysByNode)
        : undefined;
      if (junction === 'bypass') continue;

      if (isPriorityControlKind(kind) && pass.perpDistM > SERVICE_MAX_MATCH_DIST_M &&
        bestAlign.way.tags?.highway?.endsWith('_link') && !followsRamp(route.points, pass.distanceM, bestAlign)) continue;

      if ((kind === 'stop-sign' || kind === 'yield') && crossingWays.length > 0) {
        const appr = approachBearing(route.points, pass.distanceM, bestAlign.routeBrg);
        if (!priorityControlAppliesToRoute(tags!, dirTag, appr, parentBearings)) continue;
      }

      let crossStreet = crossingWays.map((cw) => wayDisplayName(cw.way)).find(Boolean);
      if (!crossStreet && isPriorityControlKind(kind)) {
        crossStreet = findForwardCrossStreet(
          bestAlign.way,
          bestAlign.nodeIndex,
          bestAlign.travelAlongWay,
          bestAlign.routeBrg,
          waysByNode,
        );
      }

      let features: LightOsmFeatures | undefined;
      if (kind === 'signal' || kind === 'pedestrian-signal') {
        const majorCross = crossingWays.length
          ? crossingWays.reduce((acc, cur) => (highwayRank(cur.way) < highwayRank(acc.way) ? cur : acc))
          : undefined;
        features = {
          routeHighway: bestAlign.way.tags?.highway,
          routeLanes: parseApproachLanes(bestAlign.way, bestAlign.travelAlongWay),
          routeTurnLanes: parseTurnLanes(bestAlign.way, bestAlign.travelAlongWay),
          routeMaxspeedMs: parseMaxspeedMs(bestAlign.way.tags?.maxspeed),
          crossHighway: majorCross?.way.tags?.highway,
          crossLanes: majorCross ? parseCrossApproachLanes(majorCross.way) : undefined,
          legCount: computeLegCount(parentBearings),
        };
      }

      rawMatches.push({
        control: {
          lat: node.lat,
          lng: node.lon,
          distanceM: pass.distanceM,
          kind,
          ...(crossStreet ? { crossStreet } : {}),
        },
        features,
        junction,
      });
    }
  }

  recoverJunctionSignals(route.points, rawMatches, crossSignals, startLightM);
  if (!rawMatches.length) return [];
  rawMatches.sort((a, b) => a.control.distanceM - b.control.distanceM);

  // Cluster controls within ~35 m along the route (dual-carriageway signals -> 1 intersection control).
  // The chosen control can absorb weaker markers on the far side. Bound every upgrade from
  // the first member so a chain of successively stronger controls cannot move the group forward.
  const clustered: TrafficControl[] = [];
  let clusterStart = rawMatches[0].control.distanceM;
  let best = rawMatches[0].control;
  let bestFeatures = rawMatches[0].features;
  let crossStreet = rawMatches[0].control.crossStreet;
  const flush = () => {
    const ctrl: TrafficControl = {
      lat: best.lat,
      lng: best.lng,
      distanceM: best.distanceM,
      kind: best.kind,
      ...(crossStreet ? { crossStreet } : {}),
    };
    if (bestFeatures && (ctrl.kind === 'signal' || ctrl.kind === 'pedestrian-signal')) {
      controlOsmFeatures.set(ctrl, bestFeatures);
    }
    clustered.push(ctrl);
  };

  for (let i = 1; i < rawMatches.length; i++) {
    const m = rawMatches[i];
    const c = m.control;
    const stronger = CONTROL_PRIORITY[c.kind] > CONTROL_PRIORITY[best.kind];
    if (c.distanceM - (stronger ? clusterStart : best.distanceM) <= CLUSTER_RADIUS_M) {
      if (stronger) {
        best = c;
        bestFeatures = mergeLightFeatures(m.features, bestFeatures);
        if (c.crossStreet) crossStreet = c.crossStreet;
      } else {
        bestFeatures = mergeLightFeatures(bestFeatures, m.features);
        if (!crossStreet && c.crossStreet) crossStreet = c.crossStreet;
      }
    } else {
      flush();
      clusterStart = c.distanceM;
      best = c;
      bestFeatures = m.features;
      crossStreet = c.crossStreet;
    }
  }
  flush();

  return clustered;
}
