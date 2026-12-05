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
import { haversineM, pointAtDistance } from './geo';
import type { LatLng, RouteCandidate } from './types';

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

type ExportableRoute = Pick<RouteCandidate, 'points' | 'maneuvers' | 'lengthM'>;

export interface ExportStops {
  origin: LatLng;
  destination: LatLng;
  waypoints: LatLng[];
}

const JUNCTION_FREE = new Set<string>(['depart', 'arrive', 'straight']);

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
  if (isLoop) n = Math.max(n, MIN_LOOP_STOPS);
  // Never more stops than there is room for between the clear zones at the ends.
  n = Math.max(0, Math.min(n, Math.floor((length - 2 * CLEAR_OF_TURN_M) / (2 * CLEAR_OF_TURN_M))));

  const turns = route.maneuvers.filter((m) => !JUNCTION_FREE.has(m.type)).map((m) => m.distanceM);
  const lo = origin.distanceM + CLEAR_OF_TURN_M;
  const hi = destination.distanceM - CLEAR_OF_TURN_M;
  const clear = (d: number) => d >= lo && d <= hi && turns.every((t) => Math.abs(t - d) >= CLEAR_OF_TURN_M);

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

/** Undefined when the route has fewer than 2 points. */
export function mapsLinksFor(route: ExportableRoute): MapsLinks | undefined {
  const s = exportStops(route);
  if (!s) return undefined;
  return { google: googleMapsUrl(s), apple: appleMapsUrl(s), stops: s.waypoints.length };
}
