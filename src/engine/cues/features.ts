/**
 * WORKSTREAM C: road features the planner and the scorer reason about:
 * hills (climbs/descents), twisty sections, stops and slow maneuvers.
 */
import { CONTROL_CLUSTER_RADIUS_M, stopWaitS } from '../../shared/signals';
import type { Maneuver, RouteCandidate, TrafficControl, TrafficControlKind } from '../../shared/types';
import { gridIndex, type RouteGrid } from './sampling';

export interface Hill {
  kind: 'climb' | 'descent';
  startIdx: number;
  endIdx: number;
  startM: number;
  endM: number;
  /** Elevation change, m (positive for climbs, negative for descents). */
  deltaM: number;
  /** Mean grade over the hill (signed). */
  avgGrade: number;
  /** Steepest smoothed grade (signed). */
  maxGrade: number;
}

/** Detects climbs/descents of at least `minDeltaM` over at least `minLengthM`. */
export function detectHills(grid: RouteGrid, minDeltaM = 15, minLengthM = 250): Hill[] {
  if (!grid.hasElevation) return [];
  const hills: Hill[] = [];
  const threshold = 0.015;
  const sign = (g: number) => (g > threshold ? 1 : g < -threshold ? -1 : 0);
  let i = 0;
  const { n, grade, dist, elev } = grid;
  while (i < n) {
    const s = sign(grade[i]);
    if (s === 0) {
      i++;
      continue;
    }
    let j = i;
    let gapStart = -1;
    while (j + 1 < n) {
      const sj = sign(grade[j + 1]);
      if (sj === s) {
        gapStart = -1;
        j++;
        continue;
      }
      // Allow short interruptions (< 120 m) of flat or opposite grade.
      if (gapStart < 0) gapStart = j + 1;
      if (dist[j + 1] - dist[gapStart] > 120) break;
      j++;
    }
    const end = gapStart >= 0 ? gapStart - 1 : j;
    const delta = elev[end] - elev[i];
    const len = dist[end] - dist[i];
    if (len >= minLengthM && Math.abs(delta) >= minDeltaM && Math.sign(delta) === s) {
      let maxGrade = 0;
      for (let k = i; k <= end; k++) if (Math.abs(grade[k]) > Math.abs(maxGrade)) maxGrade = grade[k];
      hills.push({
        kind: s > 0 ? 'climb' : 'descent',
        startIdx: i,
        endIdx: end,
        startM: dist[i],
        endM: dist[end],
        deltaM: delta,
        avgGrade: delta / len,
        maxGrade,
      });
    }
    i = Math.max(end + 1, i + 1);
  }
  return hills;
}

export interface TwistySection {
  startIdx: number;
  endIdx: number;
  startM: number;
  endM: number;
  /** Total heading change, degrees. */
  turningDeg: number;
  /** Tightest radius in the section, m. */
  minRadiusM: number;
}

/** Curvy = radius under 500 m. A twisty section is >= 800 m where >= 35 % of the road is curvy. */
export function detectTwisty(grid: RouteGrid): TwistySection[] {
  const { n, curvature, step, dist } = grid;
  const curvy = new Uint8Array(n);
  for (let i = 0; i < n; i++) curvy[i] = curvature[i] > 1 / 500 ? 1 : 0;
  const w = Math.max(3, Math.round(400 / step));
  const prefix = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + curvy[i];
  const dense = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - w);
    const hi = Math.min(n, i + w + 1);
    dense[i] = (prefix[hi] - prefix[lo]) / (hi - lo) >= 0.35 ? 1 : 0;
  }
  const out: TwistySection[] = [];
  let i = 0;
  while (i < n) {
    if (!dense[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && dense[j + 1]) j++;
    if (dist[j] - dist[i] >= 800) {
      let turning = 0;
      let maxK = 0;
      for (let k = i; k <= j; k++) {
        turning += curvature[k] * step;
        if (curvature[k] > maxK) maxK = curvature[k];
      }
      out.push({ startIdx: i, endIdx: j, startM: dist[i], endM: dist[j], turningDeg: (turning * 180) / Math.PI, minRadiusM: maxK > 0 ? 1 / maxK : Infinity });
    }
    i = j + 1;
  }
  return out;
}

export interface PlannedStop {
  idx: number;
  distanceM: number;
  maneuver: Maneuver;
  /** Expected wait at the stop, s. */
  dwellS: number;
  arrival: boolean;
  /** Traffic control causing or co-located with this stop, when known. */
  control?: TrafficControl;
}

export interface SlowPoint {
  idx: number;
  speedMs: number;
  maneuver: Maneuver;
}

const TURN_SPEED_MS: Partial<Record<Maneuver['type'], number>> = {
  'turn-left': 7,
  'turn-right': 6.5,
  'sharp-left': 5,
  'sharp-right': 4.5,
  roundabout: 6.5,
};

/** Advisory corner speed (m/s) for a turn maneuver, or undefined if not a slow turn. */
export const turnSpeedFor = (m: Maneuver): number | undefined => TURN_SPEED_MS[m.type];

/**
 * Distance (m) within which a provider maneuver (or a planned stop) and a mapped traffic control are treated
 * as the same intersection. Provider maneuver positions and OSM control nodes are often 40-100 m apart.
 */
export const CONTROL_MERGE_RADIUS_M = 90;

/**
 * Controls closer than this along the route are one intersection (OSM maps a node per approach, divided
 * roads get two, a crosswalk light sits next to the junction). Each such intersection is counted, costed
 * and cued once. Controls this close to the destination are part of arriving and are not counted.
 */
export { CONTROL_CLUSTER_RADIUS_M };

/**
 * One intersection with traffic controls, as the car meets it.
 *
 * Counting rule (DrivePlan.controls and the cue sheet agree on it): every site is counted once, by the kind of
 * its main `control`. A site either gets its own cue (stop sign/all-way stop: a stop cue; light/yield: a light
 * cue), or is covered by the stop/brake cue at the same spot, which then carries the site's savedFuel.
 */
export interface ControlSite {
  /** The intersection's main control (all-way stop > stop sign > light > crosswalk light > yield). */
  control: TrafficControl;
  /** Every control merged into this intersection (incl. `control`), in route order. */
  members: TrafficControl[];
  /** Grid sample where the car meets it (snapped to the matching maneuver, if any). */
  idx: number;
  distanceM: number;
  /** Stop sign / all-way stop: a certain stop, drawn into the SpeedPlan. */
  certain: boolean;
  /** Matched to a provider turn/stop maneuver within CONTROL_MERGE_RADIUS_M. */
  atManeuver: boolean;
  /** Its stop is already a deterministic stop in the plan (U-turn, waypoint, a nearby stop sign): no own cost or cue. */
  absorbed: boolean;
  /** Inside a queuing/stationary traffic section: the provider's jam delay already includes waiting here. */
  inJam: boolean;
}

const CONTROL_KINDS: ReadonlySet<string> = new Set<TrafficControlKind>(['signal', 'stop-sign', 'all-way-stop', 'yield', 'pedestrian-signal']);
const KIND_RANK: Record<TrafficControlKind, number> = { 'all-way-stop': 0, 'stop-sign': 1, signal: 2, 'pedestrian-signal': 3, yield: 4 };

const validCache = new WeakMap<RouteCandidate, TrafficControl[] | undefined>();

/**
 * route.trafficControls without malformed entries (non-finite distance or position, unknown kind), sorted along the route.
 * undefined when the lookup is unknown (missing / not an array). Every engine reader goes through this.
 */
export function validControls(route: RouteCandidate): TrafficControl[] | undefined {
  if (validCache.has(route)) return validCache.get(route);
  const raw: unknown = route.trafficControls;
  const out = Array.isArray(raw)
    ? (raw as unknown[])
        .filter(
          (c): c is TrafficControl =>
            !!c &&
            typeof c === 'object' &&
            Number.isFinite((c as TrafficControl).distanceM) &&
            // signalKey() and the map format lat/lng: a NaN/null position must not crash the plan or the cue list.
            Number.isFinite((c as TrafficControl).lat) &&
            Number.isFinite((c as TrafficControl).lng) &&
            CONTROL_KINDS.has((c as TrafficControl).kind),
        )
        .sort((a, b) => a.distanceM - b.distanceM)
    : undefined;
  validCache.set(route, out);
  return out;
}

export interface UnknownSpan {
  startM: number;
  endM: number;
}

const unknownSpansCache = new WeakMap<RouteCandidate, UnknownSpan[]>();

/**
 * The stretches where a partly known route's stop signs and lights could not be loaded
 * (route.trafficControlsUnknownSpans): validated, clipped to the route, sorted and merged. [] when the controls are
 * fully known, or fully unknown (validControls() is undefined then).
 */
export function unknownControlSpans(route: RouteCandidate): UnknownSpan[] {
  const hit = unknownSpansCache.get(route);
  if (hit) return hit;
  const raw: unknown = route.trafficControlsUnknownSpans;
  const lengthM = Number.isFinite(route.lengthM) ? route.lengthM : Infinity;
  const out: UnknownSpan[] = [];
  if (validControls(route) !== undefined && Array.isArray(raw)) {
    const spans = (raw as unknown[])
      .filter((s): s is UnknownSpan => !!s && typeof s === 'object' && Number.isFinite((s as UnknownSpan).startM) && Number.isFinite((s as UnknownSpan).endM))
      .map((s) => ({ startM: Math.max(0, s.startM), endM: Math.min(lengthM, s.endM) }))
      .filter((s) => s.endM > s.startM)
      .sort((a, b) => a.startM - b.startM);
    for (const s of spans) {
      const last = out.at(-1);
      if (last && s.startM <= last.endM) last.endM = Math.max(last.endM, s.endM);
      else out.push(s);
    }
  }
  unknownSpansCache.set(route, out);
  return out;
}

const isCertainStopControl = (c: TrafficControl): boolean => c.kind === 'stop-sign' || c.kind === 'all-way-stop';
const JAM: ReadonlySet<string> = new Set(['queuing', 'stationary']);

/** Groups controls within CONTROL_CLUSTER_RADIUS_M (of the group's first control) into intersections. */
function clusterSites(controls: readonly TrafficControl[], grid: RouteGrid): ControlSite[] {
  const sites: ControlSite[] = [];
  let i = 0;
  while (i < controls.length) {
    const first = controls[i];
    const members = [first];
    let j = i + 1;
    while (j < controls.length && controls[j].distanceM - first.distanceM <= CONTROL_CLUSTER_RADIUS_M) members.push(controls[j++]);
    i = j;
    let main = members[0];
    for (const c of members) if (KIND_RANK[c.kind] < KIND_RANK[main.kind]) main = c;
    const d = Math.max(0, Math.min(grid.lengthM, main.distanceM));
    sites.push({ control: main, members, idx: gridIndex(grid, d), distanceM: d, certain: isCertainStopControl(main), atManeuver: false, absorbed: false, inJam: false });
  }
  return sites;
}

/** Nearest site not yet used within `radius` of `distanceM` (sites sorted by distance). */
function nearestSite(sites: readonly ControlSite[], distanceM: number, used: Set<ControlSite>, radius = CONTROL_MERGE_RADIUS_M): ControlSite | undefined {
  let lo = 0;
  let hi = sites.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sites[mid].distanceM < distanceM - radius) lo = mid + 1;
    else hi = mid;
  }
  let best: ControlSite | undefined;
  let bestDist = Infinity;
  for (let k = lo; k < sites.length && sites[k].distanceM <= distanceM + radius; k++) {
    const s = sites[k];
    if (used.has(s)) continue;
    const delta = Math.abs(s.distanceM - distanceM);
    if (delta < bestDist) {
      best = s;
      bestDist = delta;
    }
  }
  return best;
}

export interface ManeuverConstraints {
  stops: PlannedStop[];
  slows: SlowPoint[];
  /** Traffic-control intersections (empty when controls are unknown or none). */
  sites: ControlSite[];
}

const constraintCache = new WeakMap<RouteGrid, { route: RouteCandidate; result: ManeuverConstraints }>();

/**
 * Stops (certain stop controls, likelyStop maneuvers, U-turns, arrival), slow points (turns) and the route's
 * traffic-control intersections. Memoised per (route, grid).
 */
export function maneuverConstraints(route: RouteCandidate, grid: RouteGrid): ManeuverConstraints {
  const hit = constraintCache.get(grid);
  if (hit && hit.route === route) return hit.result;
  const stops: PlannedStop[] = [];
  const slows: SlowPoint[] = [];
  const seen = new Set<number>();
  const controls = validControls(route);
  let sites = controls ? clusterSites(controls, grid) : [];
  const used = new Set<ControlSite>();
  const snap = (s: ControlSite, idx: number) => {
    used.add(s);
    s.idx = idx;
    s.distanceM = grid.dist[idx];
    s.atManeuver = true;
  };

  for (const m of route.maneuvers) {
    const d = Math.max(0, Math.min(grid.lengthM, Number.isFinite(m.distanceM) ? m.distanceM : 0));
    const idx = gridIndex(grid, d);
    if (m.type === 'depart' || idx === 0) continue;
    const arrival = m.type === 'arrive' || idx === grid.n - 1;
    if (arrival) {
      if (seen.has(idx)) continue;
      seen.add(idx);
      stops.push({ idx, distanceM: grid.dist[idx], maneuver: m, dwellS: 0, arrival: true });
      continue;
    }

    if (m.likelyStop || m.type === 'uturn') {
      const site = nearestSite(sites, d, used);
      // A turn at a traffic light or yield uses the control's stop chance rather than a blind deterministic stop.
      if (site && !site.certain && m.type !== 'uturn' && m.type !== 'waypoint') {
        snap(site, idx);
        const sp = TURN_SPEED_MS[m.type];
        if (sp !== undefined) slows.push({ idx, speedMs: sp, maneuver: m });
        continue;
      }
      if (seen.has(idx)) {
        // Another stop already sits on this sample: the control (if any) belongs to it.
        if (site) {
          snap(site, idx);
          const st = stops.find((x) => x.idx === idx && !x.arrival && !x.control);
          if (st && site.certain) {
            st.control = site.control;
            st.dwellS = stopWaitS(site.control);
          } else site.absorbed = true;
        }
        continue;
      }
      seen.add(idx);
      if (site?.certain) {
        snap(site, idx);
        stops.push({ idx, distanceM: grid.dist[idx], maneuver: m, dwellS: stopWaitS(site.control), arrival: false, control: site.control });
      } else {
        // U-turn / waypoint at a light or yield: the stop is certain anyway and already includes its wait.
        if (site) {
          snap(site, idx);
          site.absorbed = true;
        }
        stops.push({ idx, distanceM: grid.dist[idx], maneuver: m, dwellS: m.type === 'waypoint' ? 0 : 15, arrival: false });
      }
      continue;
    }

    const sp = TURN_SPEED_MS[m.type];
    if (sp !== undefined) slows.push({ idx, speedMs: sp, maneuver: m });
  }

  // Always end stopped.
  if (!seen.has(grid.n - 1)) {
    seen.add(grid.n - 1);
    stops.push({
      idx: grid.n - 1,
      distanceM: grid.lengthM,
      maneuver: { distanceM: grid.lengthM, type: 'arrive', instruction: 'Arrive at your destination', likelyStop: true },
      dwellS: 0,
      arrival: true,
    });
  }
  // Controls at the destination are part of arriving: not counted, costed or cued.
  const arrivals = stops.filter((st) => st.arrival).map((st) => st.distanceM);
  sites = sites.filter((s) => s.atManeuver || !arrivals.some((a) => Math.abs(a - s.distanceM) <= CONTROL_CLUSTER_RADIUS_M));

  // Remaining stop signs and all-way stops (e.g. straight through a stop sign with no turn maneuver).
  for (const s of sites) {
    if (!s.certain || used.has(s)) continue;
    used.add(s);
    const near = stops.find((st) => !st.arrival && Math.abs(st.distanceM - s.distanceM) <= CONTROL_CLUSTER_RADIUS_M);
    if (near || seen.has(s.idx) || s.idx === 0) {
      // Same spot as a stop already planned (or the start): that stop covers it.
      if (near) {
        s.idx = near.idx;
        s.distanceM = near.distanceM;
        if (!near.control) {
          near.control = s.control;
          near.dwellS = stopWaitS(s.control);
          continue;
        }
      }
      s.absorbed = true;
      continue;
    }
    seen.add(s.idx);
    const c = s.control;
    stops.push({
      idx: s.idx,
      distanceM: grid.dist[s.idx],
      maneuver: {
        distanceM: s.distanceM,
        type: 'straight',
        street: c.crossStreet,
        likelyStop: true,
        instruction: c.crossStreet ? `Continue past ${c.crossStreet}` : 'Continue straight',
      },
      dwellS: stopWaitS(c),
      arrival: false,
      control: c,
    });
  }
  stops.sort((a, b) => a.idx - b.idx);

  // Lights and yields at the same intersection as a deterministic stop are already a full stop there.
  // "Same intersection" is the cluster radius: the wider merge radius only absorbs provider-vs-OSM position
  // offsets for maneuvers (already matched above). A light 87 m after a stop sign is a separate intersection
  // with its own red-light cost and cue (the overlap costing starts it from the pull-away).
  const stopDists = stops.filter((st) => !st.arrival).map((st) => st.distanceM);
  for (const s of sites) {
    if (s.certain || s.absorbed || s.atManeuver) continue;
    if (stopDists.some((sd) => Math.abs(sd - s.distanceM) <= CONTROL_CLUSTER_RADIUS_M)) s.absorbed = true;
  }
  for (const s of sites) {
    const ti = grid.trafficIdx[s.idx];
    s.inJam = ti >= 0 && JAM.has(route.traffic[ti]?.severity ?? '');
  }

  const result: ManeuverConstraints = { stops, slows, sites };
  constraintCache.set(grid, { route, result });
  return result;
}

/** Grid indices of merge maneuvers (on-ramps) followed by motorway. */
export function mergePoints(route: RouteCandidate, grid: RouteGrid): Array<{ idx: number; maneuver: Maneuver }> {
  return route.maneuvers
    .filter((m) => m.type === 'merge')
    .map((m) => ({ idx: gridIndex(grid, Math.min(grid.lengthM, m.distanceM)), maneuver: m }));
}
