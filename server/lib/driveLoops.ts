/**
 * Closed loop skeleton geometry for spirited-drive discovery (moved out of server/lib/driveDiscovery.ts).
 */
import { MAX_DRIVE_SEEDS } from '../../src/shared/api';
import { bearingDeg, destination, haversineM, inBounds } from '../../src/shared/geo';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import type { DriveArea, DriveSeed, GeoBounds, LatLng } from '../../src/shared/types';
import { isPopulatedAt, populatedShareAround, type PopulatedTest } from './populationGrid';
import { hashString } from './routingShared';

/** Waypoints closer than this to the start make no loop. */
const MIN_WAYPOINT_REACH_M = 1_500;
const SQRT3 = Math.sqrt(3);

function centerLoop(area: DriveArea, heading: number, long: boolean): LatLng[] | undefined {
  const center = { lat: area.lat, lng: area.lng };
  const reachTo = (bearing: number) =>
    area.bounds ? (long ? 0.8 : 0.55) * distanceToBoxEdge(center, bearing, area.bounds) : (long ? 0.6 : 0.4) * area.radiusM;
  let ra = reachTo(heading - 30);
  let rb = reachTo(heading + 30);
  // A start on the box edge has no room on that side: skip loops that would go nowhere.
  if (Math.min(ra, rb) < MIN_WAYPOINT_REACH_M) return undefined;
  for (let attempt = 0; attempt < 3; attempt++, ra /= 2, rb /= 2) {
    if (Math.min(ra, rb) < MIN_WAYPOINT_REACH_M) break;
    const a = destination(center, heading - 30, ra);
    const b = destination(center, heading + 30, rb);
    if (isInUnitedStates(a) && isInUnitedStates(b)) return [center, a, b, center];
  }
  return undefined;
}

/**
 * An offset (remote) triangular loop [s, a, b, s] centered in the `heading` sector of `area`. Its start `s` is the
 * vertex closest to `area` (minimizing drive-to-start) while the whole loop stays inside the search circle / box and
 * inside the US.
 */
function offsetLoop(area: DriveArea, heading: number, outer: boolean): LatLng[] | undefined {
  const center = { lat: area.lat, lng: area.lng };
  const bounds = area.bounds;
  if (bounds) {
    const dEdge = distanceToBoxEdge(center, heading, bounds);
    let dSub = (outer ? 0.58 : 0.46) * dEdge;
    for (let attempt = 0; attempt < 3; attempt++, dSub *= 0.65) {
      if (dSub < MIN_WAYPOINT_REACH_M * 0.5) break;
      const sub = destination(center, heading, dSub);
      if (!inBounds(sub, bounds)) continue;
      const rcCap = (outer ? 0.3 : 0.34) * area.radiusM * 0.8 ** attempt;
      const rc = Math.min(
        0.8 * distanceToBoxEdge(sub, heading + 180, bounds),
        0.8 * distanceToBoxEdge(sub, heading - 60, bounds),
        0.8 * distanceToBoxEdge(sub, heading + 60, bounds),
        rcCap,
        0.75 * dSub,
      );
      if (SQRT3 * rc < MIN_WAYPOINT_REACH_M) continue;
      const s = destination(sub, heading + 180, rc);
      const a = destination(sub, heading - 60, rc);
      const b = destination(sub, heading + 60, rc);
      if (inBounds(s, bounds) && inBounds(a, bounds) && inBounds(b, bounds) && isInUnitedStates(s) && isInUnitedStates(a) && isInUnitedStates(b)) {
        return [s, a, b, s];
      }
    }
    return undefined;
  }

  let dSub = (outer ? 0.68 : 0.56) * area.radiusM;
  let rc = (outer ? 0.24 : 0.28) * area.radiusM;
  for (let attempt = 0; attempt < 3; attempt++, dSub *= 0.65, rc *= 0.8) {
    if (SQRT3 * rc < MIN_WAYPOINT_REACH_M) break;
    const sub = destination(center, heading, dSub);
    const s = destination(sub, heading + 180, rc);
    const a = destination(sub, heading - 60, rc);
    const b = destination(sub, heading + 60, rc);
    if (isInUnitedStates(s) && isInUnitedStates(a) && isInUnitedStates(b)) return [s, a, b, s];
  }
  return undefined;
}

/**
 * Turns one curvy-road seed (2–4 ordered points along a winding stretch) into a closed loop skeleton.
 * - With `startAtCenter`: `[center, ...pts, center]` so the loop leaves from and returns to the search center.
 * - Otherwise: starts at the stretch end closer to `area`, follows the stretch, and loops back via a lateral return
 *   waypoint inside the area and the US (picking the quieter side when `avoidPopulated` is set).
 */
export function seededLoop(
  area: DriveArea,
  seed: DriveSeed,
  opts: { startAtCenter: boolean; avoidPopulated: boolean; isPopulated: PopulatedTest },
): LatLng[] | undefined {
  const raw = seed.points;
  if (raw.length < 2 || !raw.every(isInUnitedStates)) return undefined;
  const center = { lat: area.lat, lng: area.lng };
  const pts = haversineM(center, raw[0]) <= haversineM(center, raw[raw.length - 1]) ? [...raw] : [...raw].reverse();
  if (opts.avoidPopulated && pts.every(opts.isPopulated)) return undefined;

  if (opts.startAtCenter) {
    if (!isInUnitedStates(center)) return undefined;
    const vias = pts.filter((p, i) => (i === 0 || i === pts.length - 1 ? haversineM(center, p) >= 200 : true));
    if (vias.length < 2 || haversineM(vias[0], vias[vias.length - 1]) < 300) return undefined;
    return [center, ...vias, center];
  }

  const p0 = pts[0];
  const pn = pts[pts.length - 1];
  const chord = haversineM(p0, pn);
  if (chord < 300) return undefined;
  const mid: LatLng = { lat: (p0.lat + pn.lat) / 2, lng: (p0.lng + pn.lng) / 2 };
  const chordBearing = bearingDeg(p0, pn);
  const baseOffset = Math.max(MIN_WAYPOINT_REACH_M, Math.min(0.45 * area.radiusM, Math.max(chord * 0.55, 0.22 * area.radiusM)));
  const insideArea = (p: LatLng) => (area.bounds ? inBounds(p, area.bounds) : haversineM(center, p) <= 0.95 * area.radiusM);

  const candidates: Array<{ r: LatLng; pop: number; dist: number }> = [];
  for (const side of [-90, 90]) {
    const b = (chordBearing + side + 360) % 360;
    for (const scale of [1, 0.65, 0.4]) {
      const r = destination(mid, b, baseOffset * scale);
      if (!isInUnitedStates(r) || !insideArea(r)) continue;
      if (haversineM(r, p0) < MIN_WAYPOINT_REACH_M || haversineM(r, pn) < MIN_WAYPOINT_REACH_M) continue;
      const pop = opts.avoidPopulated
        ? 0.4 * populatedShareAround(r, 1500, opts.isPopulated) +
          0.3 * legPopulatedShare(pn, r, opts.isPopulated) +
          0.3 * legPopulatedShare(r, p0, opts.isPopulated)
        : 0;
      candidates.push({ r, pop, dist: haversineM(center, r) });
      break;
    }
  }
  if (candidates.length) {
    candidates.sort((a, b) => (opts.avoidPopulated ? a.pop - b.pop || a.dist - b.dist : a.dist - b.dist));
    return [p0, ...pts.slice(1), candidates[0].r, p0];
  }
  // Coastal or tight-box fallback: loop from the area center if it is clear of both ends, else out-and-back on the road.
  if (isInUnitedStates(center) && haversineM(center, p0) >= MIN_WAYPOINT_REACH_M && haversineM(center, pn) >= MIN_WAYPOINT_REACH_M) {
    return [center, ...pts, center];
  }
  return chord >= MIN_WAYPOINT_REACH_M ? [p0, ...pts.slice(1), p0] : undefined;
}

/**
 * Closed loop skeletons across the search area.
 * - When road-tile `seeds` are provided, up to MAX_DRIVE_SEEDS loops are built through the curviest stretches, leaving
 *   at least 2 slots for regular exploratory loops so total routing calls (and latency) never increase.
 * - With `startAtCenter: true`, every loop begins and ends at `area` (center -> ... -> center).
 * - By default (`startAtCenter: false`), mixes center-anchored loops with offset (remote) loops in outer sectors of the
 *   area so loops do not have to start at the user's location.
 * Skeleton points outside the US are pulled inward; a skeleton that still leaves the US is skipped. Deterministic.
 */
export function loopSkeletons(
  area: DriveArea,
  count: number,
  opts: { avoidPopulated?: boolean; isPopulated?: PopulatedTest; startAtCenter?: boolean; seeds?: readonly DriveSeed[] } = {},
): LatLng[][] {
  const startAtCenter = opts.startAtCenter === true;
  const avoidPopulated = opts.avoidPopulated === true;
  const isPopulated = opts.isPopulated ?? isPopulatedAt;

  const seeded: LatLng[][] = [];
  if (opts.seeds?.length && count > 0) {
    const maxSeeded = Math.min(MAX_DRIVE_SEEDS, count <= 2 ? count : count - 2);
    for (const seed of opts.seeds) {
      if (seeded.length >= maxSeeded) break;
      const sk = seededLoop(area, seed, { startAtCenter, avoidPopulated, isPopulated });
      if (sk) seeded.push(sk);
    }
  }
  const rem = count - seeded.length;
  if (rem <= 0) return seeded;

  if (avoidPopulated) return [...seeded, ...quietSkeletons(area, rem, isPopulated, startAtCenter)];
  const base = Number.parseInt(hashString(`${area.lat.toFixed(3)},${area.lng.toFixed(3)}`), 36) % Math.round(360 / Math.max(1, rem));
  const out: LatLng[][] = [...seeded];
  if (startAtCenter) {
    for (let k = 0; k < rem; k++) {
      const heading = base + (k * 360) / rem;
      const sk = centerLoop(area, heading, k % 2 === 0);
      if (sk) out.push(sk);
    }
    return out;
  }

  const centerCount = rem <= 1 ? rem : Math.max(1, Math.floor(rem / 3));
  const offsetCount = rem - centerCount;
  for (let k = 0; k < centerCount; k++) {
    const heading = base + (k * 360) / centerCount;
    const sk = centerLoop(area, heading, k % 2 === 0);
    if (sk) out.push(sk);
  }
  for (let j = 0; j < offsetCount; j++) {
    const heading = base + ((j + 0.5) * 360) / offsetCount;
    const outer = j % 2 === 1;
    const sk = offsetLoop(area, heading, outer) ?? centerLoop(area, heading, !outer);
    if (sk) out.push(sk);
  }
  return out;
}

const QUIET_HEADINGS = 24;
const QUIET_SPACING = 0.7;
const QUIET_CANDIDATE_THRESHOLD = 0.25;
/** Sample spacing (m) for straight skeleton legs in quietSkeletons (Census cells are ~2 km across). */
const SKELETON_LEG_STEP_M = 1_000;

function triangleCentroid(s: LatLng, a: LatLng, b: LatLng): LatLng {
  return { lat: (s.lat + a.lat + b.lat) / 3, lng: (s.lng + a.lng + b.lng) / 3 };
}

/** Fast populated share along one straight leg, sampled every ~1 km (half a Census cell). */
function legPopulatedShare(a: LatLng, b: LatLng, test: PopulatedTest): number {
  const len = haversineM(a, b);
  const steps = Math.max(1, Math.round(len / SKELETON_LEG_STEP_M));
  let hits = 0;
  for (let s = 0; s < steps; s++) {
    const t = (s + 0.5) / steps;
    if (test({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t })) hits++;
  }
  return hits / steps;
}

/**
 * Skeletons aimed away from towns: evaluates 24 headings across reaches (and offset loops when `startAtCenter` is
 * false), scores them against the Census population grid, nudges populated waypoints onto quieter ground, and picks
 * `count` well-spaced loops. When `startAtCenter` is false and the center is in town, remote loops in quiet outer
 * sectors score lowest and win automatically.
 */
function quietSkeletons(area: DriveArea, count: number, test: PopulatedTest, startAtCenter: boolean): LatLng[][] {
  const center = { lat: area.lat, lng: area.lng };
  const base = Number.parseInt(hashString(`${area.lat.toFixed(3)},${area.lng.toFixed(3)}`), 36) % Math.round(360 / Math.max(1, count));
  const maxReach = (bearing: number) => (area.bounds ? 0.9 * distanceToBoxEdge(center, bearing, area.bounds) : 0.75 * area.radiusM);
  const reachTo = (bearing: number, long: boolean) =>
    area.bounds ? (long ? 0.8 : 0.55) * distanceToBoxEdge(center, bearing, area.bounds) : (long ? 0.6 : 0.4) * area.radiusM;
  const centerAround = startAtCenter ? 0 : populatedShareAround(center, 1500, test);

  interface Cand {
    index: number;
    heading: number;
    isRemote: boolean;
    s: LatLng;
    a: LatLng;
    b: LatLng;
    centroid: LatLng;
    score: number;
  }
  const cands: Cand[] = [];

  for (let i = 0; i < QUIET_HEADINGS; i++) {
    const heading = base + i * 15;
    // In remote-capable mode, alternate long/short on center loops and mid/outer on offset loops so we evaluate
    // 48 total candidates (24 center + 24 offset) across all 24 headings with low CPU cost.
    const centerReaches = startAtCenter ? ([true, false] as const) : ([i % 2 === 0] as const);
    for (const long of centerReaches) {
      const bearA = heading - 30;
      const bearB = heading + 30;
      let ra = reachTo(bearA, long);
      let rb = reachTo(bearB, long);
      if (Math.min(ra, rb) < MIN_WAYPOINT_REACH_M) continue;
      for (let attempt = 0; attempt < 3; attempt++, ra /= 2, rb /= 2) {
        if (Math.min(ra, rb) < MIN_WAYPOINT_REACH_M) break;
        let a = destination(center, bearA, ra);
        let b = destination(center, bearB, rb);
        if (!isInUnitedStates(a) || !isInUnitedStates(b)) continue;
        let aroundA = populatedShareAround(a, 1500, test);
        let aroundB = populatedShareAround(b, 1500, test);
        let legAB = legPopulatedShare(a, b, test);
        let legCA = startAtCenter ? 0 : legPopulatedShare(center, a, test);
        let legBC = startAtCenter ? 0 : legPopulatedShare(b, center, test);
        const combine = (arA: number, arB: number, lAB: number, lCA: number, lBC: number) =>
          startAtCenter
            ? 0.35 * arA + 0.35 * arB + 0.3 * lAB
            : 0.2 * centerAround + 0.2 * arA + 0.2 * arB + (0.4 / 3) * (lCA + lAB + lBC);
        let best = combine(aroundA, aroundB, legAB, legCA, legBC);
        const variants = (bear: number, r: number) =>
          [[bear - 10, r], [bear + 10, r], [bear - 20, r], [bear + 20, r], [bear, r * 0.8], [bear, r * 1.2]] as const;
        const slide = (which: 'a' | 'b') => {
          const cur = which === 'a' ? a : b;
          if (!test(cur)) return;
          for (const [bear, r] of variants(which === 'a' ? bearA : bearB, which === 'a' ? ra : rb)) {
            if (r > maxReach(bear) || r < MIN_WAYPOINT_REACH_M) continue;
            const p = destination(center, bear, r);
            if (!isInUnitedStates(p)) continue;
            const arP = populatedShareAround(p, 1500, test);
            if (which === 'a') {
              const lAB = legPopulatedShare(p, b, test);
              const lCA = startAtCenter ? 0 : legPopulatedShare(center, p, test);
              const sc = combine(arP, aroundB, lAB, lCA, legBC);
              if (sc < best) {
                best = sc;
                a = p;
                aroundA = arP;
                legAB = lAB;
                legCA = lCA;
              }
            } else {
              const lAB = legPopulatedShare(a, p, test);
              const lBC = startAtCenter ? 0 : legPopulatedShare(p, center, test);
              const sc = combine(aroundA, arP, lAB, legCA, lBC);
              if (sc < best) {
                best = sc;
                b = p;
                aroundB = arP;
                legAB = lAB;
                legBC = lBC;
              }
            }
          }
        };
        slide('a');
        slide('b');
        cands.push({ index: i, heading, isRemote: false, s: center, a, b, centroid: triangleCentroid(center, a, b), score: best });
        break;
      }
    }

    if (!startAtCenter) {
      const outer = i % 2 === 1;
      const sk = offsetLoop(area, heading, outer) ?? offsetLoop(area, heading, !outer);
      if (sk) {
        let [s, a, b] = sk;
        let aroundS = populatedShareAround(s, 1500, test);
        let aroundA = populatedShareAround(a, 1500, test);
        let aroundB = populatedShareAround(b, 1500, test);
        let legSA = legPopulatedShare(s, a, test);
        let legAB = legPopulatedShare(a, b, test);
        let legBS = legPopulatedShare(b, s, test);
        const combine = (arS: number, arA: number, arB: number, lSA: number, lAB: number, lBS: number) =>
          0.2 * (arS + arA + arB) + (0.4 / 3) * (lSA + lAB + lBS);
        let best = combine(aroundS, aroundA, aroundB, legSA, legAB, legBS);
        const stepM = Math.max(1_000, Math.min(3_000, 0.12 * area.radiusM));
        const validVertex = (p: LatLng, other1: LatLng, other2: LatLng): boolean => {
          if (!isInUnitedStates(p)) return false;
          if (area.bounds ? !inBounds(p, area.bounds) : haversineM(center, p) > 0.92 * area.radiusM) return false;
          return haversineM(p, other1) >= MIN_WAYPOINT_REACH_M && haversineM(p, other2) >= MIN_WAYPOINT_REACH_M;
        };
        const slideVertex = (which: 's' | 'a' | 'b') => {
          const cur = which === 's' ? s : which === 'a' ? a : b;
          if (!test(cur)) return;
          const [o1, o2] = which === 's' ? [a, b] : which === 'a' ? [s, b] : [s, a];
          for (let bear = 0; bear < 360; bear += 60) {
            const p = destination(cur, bear, stepM);
            if (!validVertex(p, o1, o2)) continue;
            const arP = populatedShareAround(p, 1500, test);
            if (which === 's') {
              const lSA = legPopulatedShare(p, a, test);
              const lBS = legPopulatedShare(b, p, test);
              const sc = combine(arP, aroundA, aroundB, lSA, legAB, lBS);
              if (sc < best) {
                best = sc;
                s = p;
                aroundS = arP;
                legSA = lSA;
                legBS = lBS;
              }
            } else if (which === 'a') {
              const lSA = legPopulatedShare(s, p, test);
              const lAB = legPopulatedShare(p, b, test);
              const sc = combine(aroundS, arP, aroundB, lSA, lAB, legBS);
              if (sc < best) {
                best = sc;
                a = p;
                aroundA = arP;
                legSA = lSA;
                legAB = lAB;
              }
            } else {
              const lAB = legPopulatedShare(a, p, test);
              const lBS = legPopulatedShare(p, s, test);
              const sc = combine(aroundS, aroundA, arP, legSA, lAB, lBS);
              if (sc < best) {
                best = sc;
                b = p;
                aroundB = arP;
                legAB = lAB;
                legBS = lBS;
              }
            }
          }
        };
        slideVertex('s');
        slideVertex('a');
        slideVertex('b');
        cands.push({ index: i, heading, isRemote: true, s, a, b, centroid: triangleCentroid(s, a, b), score: best });
      }
    }
  }

  const minGap = QUIET_SPACING * (360 / Math.max(1, count));
  const headingStep = Math.max(1, Math.ceil(minGap / 15));
  // When center and remote candidates tie on populated score (e.g. a rural area), keep ~1/3 center and ~2/3 remote.
  const tieRank = (c: Cand) => {
    if (startAtCenter) return 0;
    const preferCenter = Math.floor(c.index / headingStep) % 3 === 0;
    return c.isRemote === preferCenter ? 1 : 0;
  };
  const order = cands
    .map((c, n) => ({ c, n }))
    .sort((x, y) => x.c.score - y.c.score || x.c.index - y.c.index || tieRank(x.c) - tieRank(y.c) || x.n - y.n)
    .map((x) => x.c);
  const gap = (x: number, y: number) => {
    const d = Math.abs(x - y) % 360;
    return Math.min(d, 360 - d);
  };
  const picked: Cand[] = [];
  if (startAtCenter) {
    for (const c of order) {
      if (picked.length >= count) break;
      if (picked.every((p) => gap(p.heading, c.heading) >= minGap)) picked.push(c);
    }
    for (const c of order) {
      if (picked.length >= count) break;
      if (!picked.includes(c)) picked.push(c);
    }
    return picked.map((c) => [c.s, c.a, c.b, c.s]);
  }

  // Pass 1: well-spaced quiet loops across the compass.
  for (const c of order) {
    if (picked.length >= count) break;
    if (c.score > QUIET_CANDIDATE_THRESHOLD) break;
    if (picked.every((p) => gap(p.heading, c.heading) >= minGap)) picked.push(c);
  }
  // Pass 2: pack more spatially distinct quiet loops (e.g. a single mountain wedge beside a city) before picking town loops.
  const tightGap = Math.max(22, 0.5 * minGap);
  const minCentroidSepM = 0.25 * area.radiusM;
  for (const c of order) {
    if (picked.length >= count) break;
    if (c.score > QUIET_CANDIDATE_THRESHOLD) break;
    if (picked.includes(c)) continue;
    if (picked.every((p) => gap(p.heading, c.heading) >= tightGap && haversineM(p.centroid, c.centroid) >= minCentroidSepM)) {
      picked.push(c);
    }
  }
  // Pass 3: remaining candidates spaced by minGap.
  for (const c of order) {
    if (picked.length >= count) break;
    if (picked.includes(c)) continue;
    if (picked.every((p) => gap(p.heading, c.heading) >= minGap)) picked.push(c);
  }
  // Pass 4: fill any leftover slots with the quietest remaining spatially distinct candidates, then any remaining.
  for (const c of order) {
    if (picked.length >= count) break;
    if (picked.includes(c)) continue;
    if (picked.every((p) => haversineM(p.centroid, c.centroid) >= 0.15 * area.radiusM)) picked.push(c);
  }
  for (const c of order) {
    if (picked.length >= count) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked.map((c) => [c.s, c.a, c.b, c.s]);
}

/** Meters from `p` (inside the box) to the box edge along `bearing` (flat-earth; boxes are at most ~120 km across). */
export function distanceToBoxEdge(p: LatLng, bearing: number, b: GeoBounds): number {
  const mLat = 111_320;
  const mLng = 111_320 * Math.cos((p.lat * Math.PI) / 180);
  const dx = Math.sin((bearing * Math.PI) / 180);
  const dy = Math.cos((bearing * Math.PI) / 180);
  const toX = dx > 1e-9 ? ((b.east - p.lng) * mLng) / dx : dx < -1e-9 ? ((b.west - p.lng) * mLng) / dx : Infinity;
  const toY = dy > 1e-9 ? ((b.north - p.lat) * mLat) / dy : dy < -1e-9 ? ((b.south - p.lat) * mLat) / dy : Infinity;
  return Math.max(0, Math.min(toX, toY));
}
