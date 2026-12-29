/**
 * Pure planning decisions extracted from planRoutes():
 *  - merging incremental flavor responses (e.g. ['thrilling']) into an existing complete answer
 *  - deciding which refresh TrafficNotice (if any) to show the driver
 */
import type { RouteCandidate, RouteFlavor, RouteResponse, ScoredRoute } from '../shared/types';

export interface TrafficNotice {
  at: string;
  message: string;
  kind: 'route-changed' | 'delay-changed' | 'info';
}

/** Identity that survives refetches (provider route ids change every call). */
export const roadOf = (r: Pick<RouteCandidate, 'flavor' | 'label'>) => `${r.flavor}|${r.label}`;
const routeKey = (s: ScoredRoute | undefined) => (s ? roadOf(s.route) : '');

/**
 * Merges an incremental flavor response (e.g. ['thrilling']) into an existing complete response
 * for the same trip. Preserves warning order (existing first, then newly fetched) with deduplication.
 * Never merges into a partial/incomplete response or a different trip.
 */
export function mergeFlavorResponse(
  fetched: RouteResponse,
  existing: RouteResponse | undefined,
  opts: { flavors?: readonly RouteFlavor[]; sameInputs: boolean; existingPartial?: boolean },
): RouteResponse {
  const { flavors, sameInputs, existingPartial } = opts;
  if (!flavors?.length || !existing || !sameInputs || existingPartial) return fetched;
  const replaced = new Set(flavors);
  const fetchedIds = new Set(fetched.candidates.map((c) => c.id));
  const keptExisting = existing.candidates.filter((c) => !replaced.has(c.flavor) && !fetchedIds.has(c.id));
  return {
    ...fetched,
    candidates: [...keptExisting, ...fetched.candidates],
    warnings: [...new Set([...existing.warnings, ...fetched.warnings])],
  };
}

/** Decides what traffic notice (if any) should follow a route plan or traffic refresh. */
export function buildTrafficNotice(args: {
  isRefresh: boolean;
  silent: boolean;
  existingNotice?: TrafficNotice;
  prevScored: readonly ScoredRoute[];
  prevSelectedRouteId?: string;
  prevInputsKey?: string;
  inputsKey: string;
  scored: readonly ScoredRoute[];
  keep?: ScoredRoute;
  at?: string;
}): TrafficNotice | undefined {
  const { isRefresh, silent, existingNotice, prevScored, prevSelectedRouteId, prevInputsKey, inputsKey, scored, keep } = args;
  // A new (non-refresh) plan starts with a clean slate.
  if (!isRefresh) return undefined;
  const prevBest = prevScored[0];
  const best = scored[0];
  if (silent || !prevBest || !best) return existingNotice;

  const at = args.at ?? new Date().toISOString();
  const completeness = (r: ScoredRoute['route'] | undefined) =>
    r?.trafficControls === undefined ? 'none' : (r.trafficControlsUnknownSpans?.length ?? 0) > 0 ? 'partial' : 'full';
  const hadControls = (s: ScoredRoute) => completeness(prevScored.find((o) => routeKey(o) === routeKey(s))?.route);
  const hasControls = (s: ScoredRoute) => completeness(scored.find((o) => routeKey(o) === routeKey(s))?.route);
  const controlsChanged = [best, prevBest].some((s) => hadControls(s) !== hasControls(s));
  const was = prevInputsKey === inputsKey ? prevScored.find((s) => s.route.id === prevSelectedRouteId) : undefined;

  if (was && !keep && routeKey(was) !== routeKey(best)) {
    return {
      at,
      kind: 'route-changed',
      message: `"${was.route.label}" is no longer among the routes. Your plan is now on "${best.route.label}".`,
    };
  }
  if (routeKey(best) !== routeKey(prevBest) && controlsChanged) {
    return {
      at,
      kind: 'info',
      message: `Stop-sign and traffic-light data updated: "${best.route.label}" is now the best route for your style${keep && routeKey(keep) !== routeKey(best) ? ` (you're still on "${keep.route.label}"; tap it to switch)` : ''}.`,
    };
  }
  if (routeKey(best) !== routeKey(prevBest)) {
    return {
      at,
      kind: 'route-changed',
      message: `Traffic changed: "${best.route.label}" is now the best route for your style${keep && routeKey(keep) !== routeKey(best) ? ` (you're still on "${keep.route.label}"; tap it to switch)` : ''}.`,
    };
  }
  const shownNow = keep ?? best;
  const before = prevScored.find((s) => s.route.id === prevSelectedRouteId) ?? prevBest;
  const delta = routeKey(shownNow) === routeKey(before) ? shownNow.route.trafficDelayS - before.route.trafficDelayS : 0;
  if (Math.abs(delta) >= 120) {
    return {
      at,
      kind: 'delay-changed',
      message: `Traffic ${delta > 0 ? 'worsened' : 'eased'}: ${Math.round(Math.abs(delta) / 60)} min ${delta > 0 ? 'more' : 'less'} delay on "${shownNow.route.label}". Your drive plan was updated.`,
    };
  }
  return existingNotice;
}
