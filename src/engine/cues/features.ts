/**
 * WORKSTREAM C: road features the planner and the scorer reason about:
 * hills (climbs/descents), twisty sections, stops and slow maneuvers.
 */
import { isLight, STOP_DWELL_S } from '../../shared/signals';
import type { Maneuver, RouteCandidate, TrafficControl } from '../../shared/types';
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

/** Distance (m) within which a traffic control and a maneuver are treated as the same intersection. */
export const CONTROL_MERGE_RADIUS_M = 40;

const isCertainStopControl = (c: TrafficControl): boolean => c.kind === 'stop-sign' || c.kind === 'all-way-stop';

function nearestControl(
  controls: readonly TrafficControl[],
  distanceM: number,
  used: Set<TrafficControl>,
): TrafficControl | undefined {
  let best: TrafficControl | undefined;
  let bestDist = Infinity;
  for (const c of controls) {
    if (used.has(c)) continue;
    const delta = Math.abs(c.distanceM - distanceM);
    if (delta <= CONTROL_MERGE_RADIUS_M && delta < bestDist) {
      best = c;
      bestDist = delta;
    }
  }
  return best;
}

/** Stops (certain stop controls, likelyStop maneuvers, U-turns, arrival) and slow points (turns). */
export function maneuverConstraints(route: RouteCandidate, grid: RouteGrid): { stops: PlannedStop[]; slows: SlowPoint[] } {
  const stops: PlannedStop[] = [];
  const slows: SlowPoint[] = [];
  const seen = new Set<number>();
  const controls = route.trafficControls;
  const usedControls = new Set<TrafficControl>();

  for (const m of route.maneuvers) {
    const d = Math.max(0, Math.min(grid.lengthM, m.distanceM));
    const idx = gridIndex(grid, d);
    if (m.type === 'depart' || idx === 0) continue;
    const arrival = m.type === 'arrive' || idx === grid.n - 1;
    if (arrival) {
      if (seen.has(idx)) continue;
      seen.add(idx);
      stops.push({ idx, distanceM: grid.dist[idx], maneuver: m, dwellS: 0, arrival: true });
      continue;
    }

    const nearby = controls ? nearestControl(controls, d, usedControls) : undefined;
    if (m.likelyStop || m.type === 'uturn') {
      // When trafficControls is known, a turn at a traffic light or yield uses the control's stop chance
      // rather than a blind deterministic stop (U-turns/waypoints still stop).
      if (nearby && (isLight(nearby.kind) || nearby.kind === 'yield') && m.type !== 'uturn' && m.type !== 'waypoint') {
        const sp = TURN_SPEED_MS[m.type];
        if (sp !== undefined) slows.push({ idx, speedMs: sp, maneuver: m });
        continue;
      }
      if (seen.has(idx)) continue;
      seen.add(idx);
      if (nearby && isCertainStopControl(nearby)) {
        usedControls.add(nearby);
        stops.push({
          idx,
          distanceM: grid.dist[idx],
          maneuver: m,
          dwellS: STOP_DWELL_S[nearby.kind],
          arrival: false,
          control: nearby,
        });
      } else {
        stops.push({
          idx,
          distanceM: grid.dist[idx],
          maneuver: m,
          dwellS: m.type === 'waypoint' ? 0 : 15,
          arrival: false,
        });
      }
      continue;
    }

    const sp = TURN_SPEED_MS[m.type];
    if (sp !== undefined) slows.push({ idx, speedMs: sp, maneuver: m });
  }

  // Add remaining stop signs and all-way stops (e.g. straight through a stop sign with no turn maneuver).
  if (controls) {
    for (const c of controls) {
      if (!isCertainStopControl(c) || usedControls.has(c)) continue;
      const d = Math.max(0, Math.min(grid.lengthM, c.distanceM));
      const idx = gridIndex(grid, d);
      if (idx === 0 || idx === grid.n - 1) continue;
      const existing = stops.find((st) => Math.abs(st.distanceM - grid.dist[idx]) <= CONTROL_MERGE_RADIUS_M);
      if (existing) {
        // Merge into an existing non-arrival stop if it didn't already have a control.
        if (!existing.arrival && !existing.control) {
          existing.control = c;
          existing.dwellS = STOP_DWELL_S[c.kind];
          usedControls.add(c);
        }
        continue;
      }
      if (seen.has(idx)) continue;
      seen.add(idx);
      usedControls.add(c);
      const stName = c.crossStreet;
      stops.push({
        idx,
        distanceM: grid.dist[idx],
        maneuver: {
          distanceM: d,
          type: 'straight',
          street: stName,
          likelyStop: true,
          instruction: stName ? `Continue past ${stName}` : 'Continue straight',
        },
        dwellS: STOP_DWELL_S[c.kind],
        arrival: false,
        control: c,
      });
    }
  }

  // Always end stopped.
  if (!seen.has(grid.n - 1)) {
    stops.push({
      idx: grid.n - 1,
      distanceM: grid.lengthM,
      maneuver: { distanceM: grid.lengthM, type: 'arrive', instruction: 'Arrive at your destination', likelyStop: true },
      dwellS: 0,
      arrival: true,
    });
  }
  stops.sort((a, b) => a.idx - b.idx);
  return { stops, slows };
}

/** Grid indices of merge maneuvers (on-ramps) followed by motorway. */
export function mergePoints(route: RouteCandidate, grid: RouteGrid): Array<{ idx: number; maneuver: Maneuver }> {
  return route.maneuvers
    .filter((m) => m.type === 'merge')
    .map((m) => ({ idx: gridIndex(grid, Math.min(grid.lengthM, m.distanceM)), maneuver: m }));
}
