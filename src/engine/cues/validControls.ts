/** A route's usable traffic controls. On its own because the map needs it on the first screen, and the rest of features.ts not. */
import type { RouteCandidate, TrafficControl, TrafficControlKind } from '../../shared/types';

const CONTROL_KINDS: ReadonlySet<string> = new Set<TrafficControlKind>(['signal', 'stop-sign', 'all-way-stop', 'yield', 'pedestrian-signal']);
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
