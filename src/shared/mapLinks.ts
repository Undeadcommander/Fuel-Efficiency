/**
 * "Open in Google Maps / Apple Maps" links for a route.
 *
 * Neither app takes a full path, only an origin, a destination and a few stops in between, and each app then
 * routes between those stops itself. To make it follow *our* route, we pin it with stops spread evenly along
 * the route, each nudged away from junctions: a stop placed at a turn can make the app approach from the
 * wrong side or add a detour.
 *
 * Google: https://developers.google.com/maps/documentation/urls/get-started (directions, up to 9 waypoints,
 * 2,048-character URLs). Apple: unified Maps URLs, https://maps.apple.com/directions with repeated `waypoint`
 * (iOS 18.4 / macOS 15.4 and later).
 */
import { haversineM, pointAtDistance, withCumulativeDistance } from './geo';
import type { LatLng, RouteCandidate, RoutePoint } from './types';

export interface MapsLinks {
  /** https://www.google.com/maps/dir/?api=1&… */
  google: string;
  /** https://maps.apple.com/directions?… */
  apple: string;
  /** Intermediate stops used to pin the route (0..MAX_EXPORT_STOPS). */
  stops: number;
}

/** Google's documented limit outside mobile browsers; we use the same for Apple Maps. */
export const MAX_EXPORT_STOPS = 9;
/** Roughly one stop per this much road, so short routes get few stops. */
const STOP_SPACING_M = 3_000;
/** A loop with fewer stops has no shape: the apps would route from the start straight back to it. */
const MIN_LOOP_STOPS = 3;
/** Start and finish this close together make the route a loop. */
const LOOP_CLOSE_M = 300;
/** Keep stops at least this far from a junction turn and from the start and finish. */
const CLEAR_OF_TURN_M = 150;
const NUDGE_STEP_M = 50;

type ExportableRoute = Pick<RouteCandidate, 'points' | 'maneuvers' | 'lengthM'> & Partial<Pick<RouteCandidate, 'roadSections'>>;

export interface ExportStops {
  origin: LatLng;
  destination: LatLng;
  waypoints: LatLng[];
}

const JUNCTION_FREE = new Set<string>(['depart', 'arrive', 'straight']);

const INTERCHANGE = new Set<string>(['merge', 'exit', 'roundabout']);
/** Extra markers around interchanges, so stops stay ~450 m clear of them (with CLEAR_OF_TURN_M). */
const INTERCHANGE_OFFSETS_M = [-300, -150, 150, 300];
/** Marker spacing along motorway sections (must be < 2 * CLEAR_OF_TURN_M so no spot inside is clear). */
const MOTORWAY_MARKER_M = 200;
/** Safely below MAX_EXPORT_TURNS (5,000) in server/lib/exportCheck.ts. */
const MAX_EXPORT_TURNS_OUT = 4_500;

/**
 * Route distances (m) of the junction turns that stops must stay clear of: every real turn, widened zones around
 * merges/exits/roundabouts, and (when `roadSections` is given) markers along motorway sections.
 */
export function exportTurnsM(route: Pick<RouteCandidate, 'maneuvers'> & Partial<Pick<RouteCandidate, 'roadSections' | 'lengthM'>>): number[] {
  const real = route.maneuvers
    .filter((m) => !JUNCTION_FREE.has(m.type) && Number.isFinite(m.distanceM))
    .map((m) => m.distanceM);
  const limit = typeof route.lengthM === 'number' && Number.isFinite(route.lengthM) && route.lengthM > 0 ? route.lengthM : Infinity;

  const interchange: number[] = [];
  for (const m of route.maneuvers) {
    if (!INTERCHANGE.has(m.type) || !Number.isFinite(m.distanceM)) continue;
    for (const o of INTERCHANGE_OFFSETS_M) {
      const d = m.distanceM + o;
      if (d >= 0 && d <= limit) interchange.push(d);
    }
  }

  const motorwayRuns: number[][] = [];
  for (const s of route.roadSections ?? []) {
    if (s.kind !== 'motorway' || !Number.isFinite(s.startDistanceM) || !Number.isFinite(s.endDistanceM) || !(s.endDistanceM > s.startDistanceM)) continue;
    const run: number[] = [];
    for (let d = s.startDistanceM; d < s.endDistanceM; d += MOTORWAY_MARKER_M) run.push(d);
    run.push(s.endDistanceM);
    motorwayRuns.push(run);
  }

  if (!interchange.length && !motorwayRuns.length) return real.length > MAX_EXPORT_TURNS_OUT ? real.slice(0, MAX_EXPORT_TURNS_OUT) : real;

  const uniq = (xs: number[]) => [...new Set(xs.map(Math.round))];
  let keep = uniq([...real, ...interchange]);
  if (keep.length > MAX_EXPORT_TURNS_OUT) keep = keep.slice(0, MAX_EXPORT_TURNS_OUT);
  const have = new Set(keep);
  let motorway = uniq(motorwayRuns.flat()).filter((d) => !have.has(d));
  const room = MAX_EXPORT_TURNS_OUT - keep.length;
  if (motorway.length > room) {
    // Graceful degradation on >900 km motorway routes: keep all real turns/interchanges and thin motorway markers evenly.
    const step = motorway.length / room;
    motorway = Array.from({ length: room }, (_, i) => motorway[Math.floor(i * step)]);
  }
  return [...keep, ...motorway].sort((a, b) => a - b);
}

/** Turn-by-turn "directions to the start" links (no origin: the app uses the current GPS position). */
export interface StartLinks {
  /** https://www.google.com/maps/dir/?api=1&destination=...&travelmode=driving (no origin -> current GPS) */
  google: string;
  /** https://maps.apple.com/?daddr=...&dirflg=d (works on every iOS/macOS version; no saddr -> current GPS) */
  apple: string;
  /** https://waze.com/ul?ll=...&navigate=yes */
  waze: string;
}

/** The origin, destination and the stops that pin the route, in route order. */
export function exportStops(route: ExportableRoute, max = MAX_EXPORT_STOPS): ExportStops | undefined {
  const { points } = route;
  if (points.length < 2) return undefined;
  const origin = points[0];
  const destination = points[points.length - 1];
  const length = destination.distanceM - origin.distanceM;
  if (!(length > 0)) return undefined;

  const isLoop = haversineM(origin, destination) <= LOOP_CLOSE_M;
  let n = Math.min(max, Math.ceil(length / STOP_SPACING_M));
  if (isLoop) n = Math.max(n, Math.min(MIN_LOOP_STOPS, max)); // a loop wants three stops, but never more than `max`
  // Never more stops than there is room for between the clear zones at the ends.
  n = Math.max(0, Math.min(n, Math.floor((length - 2 * CLEAR_OF_TURN_M) / (2 * CLEAR_OF_TURN_M))));

  const turns = exportTurnsM(route);
  const lo = origin.distanceM + CLEAR_OF_TURN_M;
  const hi = destination.distanceM - CLEAR_OF_TURN_M;
  turns.sort((a, b) => a - b);
  const clear = (d: number) => {
    if (d < lo || d > hi) return false;
    // The first turn that is not too far back to matter: the only one that can be too close.
    let [a, b] = [0, turns.length];
    while (a < b) {
      const mid = (a + b) >> 1;
      if (turns[mid]! <= d - CLEAR_OF_TURN_M) a = mid + 1;
      else b = mid;
    }
    return a === turns.length || turns[a]! >= d + CLEAR_OF_TURN_M;
  };

  const spacing = length / (n + 1);
  const reach = Math.max(NUDGE_STEP_M, spacing / 3);
  const waypoints: LatLng[] = [];
  let prev = -Infinity;
  for (let i = 1; i <= n; i++) {
    const target = origin.distanceM + spacing * i;
    let at = Math.min(hi, Math.max(lo, target));
    for (let k = 0; k * NUDGE_STEP_M <= reach; k++) {
      const after = target + k * NUDGE_STEP_M;
      const before = target - k * NUDGE_STEP_M;
      if (clear(after)) {
        at = after;
        break;
      }
      if (clear(before)) {
        at = before;
        break;
      }
    }
    if (at <= prev) continue; // keep stops in route order
    prev = at;
    const p = pointAtDistance(points, at);
    waypoints.push({ lat: p.lat, lng: p.lng });
  }
  return { origin: { lat: origin.lat, lng: origin.lng }, destination: { lat: destination.lat, lng: destination.lng }, waypoints };
}

/** "lat,lng" to 5 decimals (about a meter). */
const coord = (p: LatLng) => `${+p.lat.toFixed(5)},${+p.lng.toFixed(5)}`;

export function googleMapsUrl(s: ExportStops): string {
  const q = new URLSearchParams({ api: '1', origin: coord(s.origin), destination: coord(s.destination), travelmode: 'driving' });
  if (s.waypoints.length) q.set('waypoints', s.waypoints.map(coord).join('|'));
  return `https://www.google.com/maps/dir/?${q.toString()}`;
}

export function appleMapsUrl(s: ExportStops): string {
  const q = new URLSearchParams({ source: coord(s.origin), destination: coord(s.destination) });
  for (const w of s.waypoints) q.append('waypoint', coord(w));
  q.set('mode', 'driving');
  return `https://maps.apple.com/directions?${q.toString()}`;
}

export function directionsToStartLinks(start: LatLng): StartLinks {
  const c = coord(start);
  const g = new URLSearchParams({ api: '1', destination: c, travelmode: 'driving' });
  const a = new URLSearchParams({ daddr: c, dirflg: 'd' });
  const w = new URLSearchParams({ ll: c, navigate: 'yes' });
  return {
    google: `https://www.google.com/maps/dir/?${g.toString()}`,
    apple: `https://maps.apple.com/?${a.toString()}`,
    waze: `https://waze.com/ul?${w.toString()}`,
  };
}

/** Undefined when the route has no points. */
export function startLinksFor(route: Pick<RouteCandidate, 'points'>): StartLinks | undefined {
  return route.points.length === 0 ? undefined : directionsToStartLinks(route.points[0]);
}

/** Undefined when the route has fewer than 2 points. */
export function mapsLinksFor(route: ExportableRoute): MapsLinks | undefined {
  const s = exportStops(route);
  if (!s) return undefined;
  return { google: googleMapsUrl(s), apple: appleMapsUrl(s), stops: s.waypoints.length };
}

// ---------------------------------------------------------------------------
// Router-checked stops (server: POST /api/export-stops)
// ---------------------------------------------------------------------------

/**
 * Routes a fastest-route trip through `stops` in order (first = origin, last = destination), the way Google/Apple
 * Maps would, and returns the full path. Should allow U-turns at stops (OSRM `continue_straight=false`), as the
 * map apps do. Throws when no route can be found.
 */
export type StopsRouter = (stops: LatLng[], signal?: AbortSignal) => Promise<LatLng[]>;

export interface RefinedStops extends ExportStops {
  /** The router, through these stops, stayed on the route everywhere. */
  verified: boolean;
  /** Meters of the route the router still skips. */
  offRouteM: number;
  /** Router calls made. */
  checks: number;
}

export interface RefineOptions {
  max?: number;
  /** Router calls allowed (default 5). */
  maxChecks?: number;
  signal?: AbortSignal;
}

/** A route point closer than this to the router's path counts as followed (map data differs by a few meters). */
const CHECK_TOLERANCE_M = 60;
/** Skipped stretches shorter than this are junction-shape noise, not a different road. */
const MIN_SKIP_M = 250;
/** Followed gaps shorter than this inside a skipped stretch don't split it. */
const MERGE_GAP_M = 100;
const SAMPLE_STEP_M = 25;
/** The check starts from roughly one stop per this much road and adds stops only where the router leaves the route. */
const SEED_SPACING_M = 8_000;
/** Two stops closer than this pin nothing extra. */
const MIN_STOP_GAP_M = 300;
const DEFAULT_MAX_CHECKS = 5;

interface Skip {
  from: number;
  to: number;
}

interface CheckResult {
  /** Stretches of our route (route distances) the router did not drive. */
  skips: Skip[];
  skippedM: number;
  /** Meters the router drove away from our route. */
  extraM: number;
}

/** Point-to-polyline "within tolerance" tests through a coarse grid of the polyline's segments. */
function nearIndex(line: LatLng[], tolM: number): (p: LatLng) => boolean {
  if (!line.length) return () => false;
  const lat0 = line[0].lat;
  const kx = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110_540;
  const xy = (p: LatLng) => [(p.lng - line[0].lng) * kx, (p.lat - lat0) * ky] as const;
  const cell = Math.max(tolM * 2, 200);
  const grid = new Map<string, number[]>();
  const pts = line.map(xy);
  for (let i = 0; i < pts.length; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[Math.min(i + 1, pts.length - 1)];
    for (let cx = Math.floor(Math.min(ax, bx) / cell); cx <= Math.floor(Math.max(ax, bx) / cell); cx++) {
      for (let cy = Math.floor(Math.min(ay, by) / cell); cy <= Math.floor(Math.max(ay, by) / cell); cy++) {
        const key = `${cx},${cy}`;
        const list = grid.get(key);
        if (list) list.push(i);
        else grid.set(key, [i]);
      }
    }
  }
  const tol2 = tolM * tolM;
  return (p) => {
    const [px, py] = xy(p);
    for (let cx = Math.floor((px - tolM) / cell); cx <= Math.floor((px + tolM) / cell); cx++) {
      for (let cy = Math.floor((py - tolM) / cell); cy <= Math.floor((py + tolM) / cell); cy++) {
        for (const i of grid.get(`${cx},${cy}`) ?? []) {
          const [ax, ay] = pts[i];
          const [bx, by] = pts[Math.min(i + 1, pts.length - 1)];
          const dx = bx - ax;
          const dy = by - ay;
          const len2 = dx * dx + dy * dy;
          const t = len2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
          const ex = ax + dx * t - px;
          const ey = ay + dy * t - py;
          if (ex * ex + ey * ey <= tol2) return true;
        }
      }
    }
    return false;
  };
}

/** Points every `step` meters along a route (ends included), with their route distance. */
function sampleAlong(points: RoutePoint[], step: number): RoutePoint[] {
  const start = points[0].distanceM;
  const end = points[points.length - 1].distanceM;
  const out: RoutePoint[] = [];
  for (let d = start; d < end; d += step) out.push(pointAtDistance(points, d));
  out.push(points[points.length - 1]);
  return out;
}

/** Runs of `false` in `ok` (by sample distance), merging runs split by short `true` gaps, keeping long ones. */
function offRuns(samples: RoutePoint[], ok: boolean[]): Skip[] {
  const runs: Skip[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (ok[i]) continue;
    const from = samples[i].distanceM;
    while (i + 1 < samples.length && !ok[i + 1]) i++;
    const to = samples[i].distanceM;
    const last = runs[runs.length - 1];
    if (last && from - last.to <= MERGE_GAP_M) last.to = to;
    else runs.push({ from, to });
  }
  return runs.filter((r) => r.to - r.from >= MIN_SKIP_M);
}

/** Compares the router's path through the stops with our route, both ways. */
function compareWithRoute(ourSamples: RoutePoint[], nearOurs: (p: LatLng) => boolean, path: LatLng[]): CheckResult {
  const nearPath = nearIndex(path, CHECK_TOLERANCE_M);
  const skips = offRuns(
    ourSamples,
    ourSamples.map((p) => nearPath(p)),
  );
  const pathSamples = path.length >= 2 ? sampleAlong(withCumulativeDistance(path), SAMPLE_STEP_M) : [];
  const extra = offRuns(
    pathSamples,
    pathSamples.map((p) => nearOurs(p)),
  );
  const sum = (runs: Skip[]) => runs.reduce((a, r) => a + (r.to - r.from), 0);
  return { skips, skippedM: sum(skips), extraM: sum(extra) };
}

const badness = (r: CheckResult) => r.skippedM + r.extraM;

/**
 * Stops checked with `router` (a stand-in for Google/Apple Maps routing). Starts from a few evenly spaced stops,
 * asks the router to drive through them, and puts a stop in the middle of every stretch of our route it skipped
 * (typically a twisty road it shortcuts, or one it left by U-turning at a stop), then checks again. Remaining
 * stops (up to as many as the plain export uses) go where the route strays farthest from a straight line, since
 * that is where a map app has the most to shortcut. Never throws on router failure: without any successful
 * check it returns the plain `exportStops` result, unverified.
 */
export async function refineExportStops(route: ExportableRoute, router: StopsRouter, opts: RefineOptions = {}): Promise<RefinedStops | undefined> {
  const max = opts.max ?? MAX_EXPORT_STOPS;
  const maxChecks = Math.max(1, opts.maxChecks ?? DEFAULT_MAX_CHECKS);
  const plain = exportStops(route, max);
  if (!plain) return undefined;
  const unverified: RefinedStops = { ...plain, verified: false, offRouteM: 0, checks: 0 };
  const budget = plain.waypoints.length;
  if (budget === 0) return unverified;

  const { points } = route;
  const start = points[0].distanceM;
  const end = points[points.length - 1].distanceM;
  const length = end - start;
  const lo = start + CLEAR_OF_TURN_M;
  const hi = end - CLEAR_OF_TURN_M;
  const turns = exportTurnsM(route);
  const isLoop = haversineM(plain.origin, plain.destination) <= LOOP_CLOSE_M;

  const gapOk = (d: number, stops: number[]) => stops.every((s) => Math.abs(s - d) >= MIN_STOP_GAP_M);
  const clearOfTurns = (d: number) => turns.every((t) => Math.abs(t - d) >= CLEAR_OF_TURN_M);
  /** The free spot in [a, b] closest to `target`: clear of turns if possible, always clear of other stops. */
  const spotNear = (target: number, a: number, b: number, stops: number[]): number | undefined => {
    a = Math.max(a, lo);
    b = Math.min(b, hi);
    if (a > b) return undefined;
    target = Math.min(b, Math.max(a, target));
    const reach = Math.max(target - a, b - target);
    let fallback: number | undefined;
    for (let k = 0; k * NUDGE_STEP_M <= reach; k++) {
      for (const d of [target + k * NUDGE_STEP_M, target - k * NUDGE_STEP_M]) {
        if (d < a || d > b || !gapOk(d, stops)) continue;
        if (clearOfTurns(d)) return d;
        fallback ??= d;
      }
    }
    return fallback;
  };
  const insert = (stops: number[], d: number) => [...stops, d].sort((x, y) => x - y);

  // A few evenly spaced seed stops; a loop needs at least three or it has no shape.
  const seedN = Math.min(budget, Math.max(isLoop ? MIN_LOOP_STOPS : 0, Math.floor(length / SEED_SPACING_M)));
  let seeds: number[] = [];
  for (let i = 1; i <= seedN; i++) {
    const spacing = length / (seedN + 1);
    const d = spotNear(start + spacing * i, start + spacing * (i - 0.5), start + spacing * (i + 0.5), seeds);
    if (d !== undefined) seeds = insert(seeds, d);
  }

  const ourSamples = sampleAlong(points, SAMPLE_STEP_M);
  const nearOurs = nearIndex(points, CHECK_TOLERANCE_M);
  const stopsAt = (ds: number[]) => [plain.origin, ...ds.map((d) => pointAtDistance(points, d)).map(({ lat, lng }) => ({ lat, lng })), plain.destination];
  let checks = 0;
  const check = async (ds: number[]): Promise<CheckResult | undefined> => {
    if (opts.signal?.aborted) return undefined;
    checks++;
    try {
      return compareWithRoute(ourSamples, nearOurs, await router(stopsAt(ds), opts.signal));
    } catch {
      return undefined;
    }
  };

  // Check, then pin every skipped stretch with a stop in its middle; repeat while that helps.
  // One check is kept back for the final stop set.
  let best: { stops: number[]; result: CheckResult } | undefined;
  const stuck: Skip[] = [];
  let tried: Skip[] = [];
  let current = seeds;
  while (checks < Math.max(1, maxChecks - 1)) {
    const result = await check(current);
    if (!result) break;
    if (!best || badness(result) < badness(best.result)) best = { stops: current, result };
    else stuck.push(...tried); // those stops didn't help: the router won't take that road even when pinned
    if (badness(best.result) === 0) break;
    const overlapsStuck = (r: Skip) => stuck.some((s) => r.from <= s.to && s.from <= r.to);
    let next = best.stops;
    tried = [];
    for (const run of [...best.result.skips].sort((x, y) => y.to - y.from - (x.to - x.from))) {
      if (overlapsStuck(run)) continue;
      let kept = next;
      if (next.length >= max) {
        // Out of stops: give up the one pinning the straightest stretch (least for an app to shortcut). The next
        // check keeps the swap only if the router does better.
        const added = new Set(next.filter((d) => !best!.stops.includes(d)));
        const ends = [start, ...next, end];
        let drop = -1;
        let least = Infinity;
        for (let i = 1; i + 1 < ends.length; i++) {
          if (added.has(ends[i]) || (ends[i] >= run.from && ends[i] <= run.to)) continue;
          const excess = ends[i + 1] - ends[i - 1] - haversineM(pointAtDistance(points, ends[i - 1]), pointAtDistance(points, ends[i + 1]));
          if (excess < least) {
            least = excess;
            drop = i - 1;
          }
        }
        if (drop < 0) break;
        kept = next.filter((_, i) => i !== drop);
      }
      const d = spotNear((run.from + run.to) / 2, run.from, run.to, kept);
      if (d === undefined) {
        stuck.push(run);
        continue;
      }
      next = insert(kept, d);
      tried.push(run);
    }
    if (!tried.length) break;
    current = next;
  }
  if (!best) return checks > 0 || opts.signal?.aborted ? { ...unverified, checks } : unverified;

  // Spend the rest of the budget where the route strays farthest from a straight line between stops.
  let filled = best.stops;
  const full = new Set<number>();
  while (filled.length < Math.max(budget, best.stops.length) && filled.length < max) {
    const ends = [start, ...filled, end];
    let pick = -1;
    let excess = -Infinity;
    for (let i = 0; i + 1 < ends.length; i++) {
      if (full.has(ends[i])) continue;
      const e = ends[i + 1] - ends[i] - haversineM(pointAtDistance(points, ends[i]), pointAtDistance(points, ends[i + 1]));
      if (e > excess) {
        excess = e;
        pick = i;
      }
    }
    if (pick < 0) break;
    const [a, b] = [ends[pick], ends[pick + 1]];
    const d = spotNear((a + b) / 2, a + MIN_STOP_GAP_M, b - MIN_STOP_GAP_M, filled);
    if (d === undefined) full.add(a);
    else filled = insert(filled, d);
  }

  let final = best;
  if (filled.length > best.stops.length && checks < maxChecks) {
    const result = await check(filled);
    // More stops on the route only pin it harder; keep them unless the router did worse through them.
    if (!result) final = { stops: filled, result: best.result };
    else if (badness(result) <= badness(best.result)) final = { stops: filled, result };
  }
  const verified = badness(final.result) === 0;
  return {
    origin: plain.origin,
    destination: plain.destination,
    waypoints: stopsAt(final.stops).slice(1, -1),
    verified,
    offRouteM: Math.round(final.result.skippedM),
    checks,
  };
}
