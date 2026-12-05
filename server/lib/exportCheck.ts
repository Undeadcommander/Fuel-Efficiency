/**
 * WORKSTREAM B: server side of the "Open in Google/Apple Maps" stop check (POST /api/export-stops).
 * The algorithm lives in src/shared/mapLinks.ts (refineExportStops); this file supplies the OSRM router it calls
 * and validates the request body.
 */
import { MAX_EXPORT_POINTS } from '../../src/shared/api';
import { withCumulativeDistance } from '../../src/shared/geo';
import type { StopsRouter } from '../../src/shared/mapLinks';
import type { Maneuver, RouteCandidate } from '../../src/shared/types';
import { fetchOsrmRoutes } from './osrm';

const MAX_EXPORT_TURNS = 5_000;

/** A fastest-route router through the stops that allows U-turns at them, like the map apps. */
export const osrmStopsRouter: StopsRouter = async (stops, signal) => {
  const routes = await fetchOsrmRoutes(stops, { continueStraight: false, signal });
  return routes[0].geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
};

export type ExportRoute = Pick<RouteCandidate, 'points' | 'maneuvers' | 'lengthM'>;

const isCoord = (x: unknown, limit: number): x is number => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= limit;

/** Validates an ExportStopsRequestBody and builds the route refineExportStops works on. Distances are recomputed here. */
export function exportRouteFromBody(body: unknown): { route: ExportRoute } | { error: string } {
  if (!body || typeof body !== 'object') return { error: 'Send a JSON body with points and turnsM.' };
  const { points, turnsM } = body as { points?: unknown; turnsM?: unknown };
  if (!Array.isArray(points) || points.length < 2) return { error: 'Send at least two route points.' };
  if (points.length > MAX_EXPORT_POINTS) return { error: `Send at most ${MAX_EXPORT_POINTS} route points; thin the route first.` };
  if (!Array.isArray(turnsM)) return { error: 'turnsM must be an array of distances in meters.' };
  if (turnsM.length > MAX_EXPORT_TURNS) return { error: `Send at most ${MAX_EXPORT_TURNS} turns.` };

  const coords: Array<{ lat: number; lng: number }> = [];
  for (const [i, p] of points.entries()) {
    const o = p as { lat?: unknown; lng?: unknown } | null;
    if (!o || typeof o !== 'object' || !isCoord(o.lat, 90) || !isCoord(o.lng, 180)) {
      return { error: `Point ${i + 1} needs a numeric latitude and longitude.` };
    }
    coords.push({ lat: o.lat, lng: o.lng });
  }
  if (!turnsM.every((t) => typeof t === 'number' && Number.isFinite(t))) return { error: 'turnsM must contain only finite numbers.' };

  const routePoints = withCumulativeDistance(coords);
  const lengthM = routePoints[routePoints.length - 1].distanceM;
  if (!(lengthM > 0)) return { error: 'The route has no length.' };

  const maneuvers: Maneuver[] = (turnsM as number[]).map((t) => ({
    distanceM: Math.min(lengthM, Math.max(0, t)),
    type: 'turn-right',
    instruction: '',
    likelyStop: false,
  }));
  return { route: { points: routePoints, maneuvers, lengthM } };
}
