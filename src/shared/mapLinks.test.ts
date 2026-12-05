import { describe, expect, it } from 'vitest';
import { SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_TWISTY_DRIVE } from './fixtures/drives';
import { SAMPLE_ECO_ROUTE } from './fixtures/routes';
import { haversineM, withCumulativeDistance, destination } from './geo';
import { appleMapsUrl, exportStops, googleMapsUrl, MAX_EXPORT_STOPS, mapsLinksFor } from './mapLinks';
import type { LatLng, Maneuver, RouteCandidate } from './types';

/** Shortest distance from `p` to any point of the route (routes in fixtures are densely sampled). */
const offRouteM = (route: RouteCandidate, p: LatLng) => Math.min(...route.points.map((q) => haversineM(p, q)));

const straight = (lengthM: number, maneuvers: Maneuver[] = []) => {
  const start = { lat: 37.2, lng: -122 };
  const coords = Array.from({ length: Math.round(lengthM / 20) + 1 }, (_, i) => destination(start, 45, i * 20));
  const points = withCumulativeDistance(coords);
  return { points, maneuvers, lengthM: points.at(-1)!.distanceM };
};

describe('exportStops', () => {
  it('pins a loop with up to 9 stops on the route, in route order, starting and ending at its start', () => {
    const route = SAMPLE_TWISTY_DRIVE.route;
    const s = exportStops(route)!;
    expect(s.origin).toEqual({ lat: route.points[0].lat, lng: route.points[0].lng });
    expect(haversineM(s.origin, s.destination)).toBeLessThan(300);
    expect(s.waypoints.length).toBeGreaterThanOrEqual(3);
    expect(s.waypoints.length).toBeLessThanOrEqual(MAX_EXPORT_STOPS);
    let last = -1;
    for (const w of s.waypoints) {
      expect(offRouteM(route, w)).toBeLessThan(30);
      const idx = route.points.reduce((best, q, i) => (haversineM(w, q) < haversineM(w, route.points[best]) ? i : best), 0);
      expect(idx).toBeGreaterThan(last);
      last = idx;
    }
  });

  it('keeps stops away from junction turns', () => {
    const r = straight(12_000);
    const plain = exportStops(r)!;
    // Put a turn exactly where each stop would land.
    const at = plain.waypoints.map((w) => r.points.reduce((best, q) => (haversineM(w, q) < haversineM(w, best) ? q : best)).distanceM);
    const turns: Maneuver[] = at.map((d) => ({ distanceM: d, type: 'turn-right', instruction: 'Turn right', likelyStop: true }));
    const nudged = exportStops({ ...r, maneuvers: turns })!;
    expect(nudged.waypoints).toHaveLength(plain.waypoints.length);
    for (const w of nudged.waypoints) {
      const d = r.points.reduce((best, q) => (haversineM(w, q) < haversineM(w, best) ? q : best)).distanceM;
      for (const t of at) expect(Math.abs(d - t)).toBeGreaterThanOrEqual(140);
    }
  });

  it('uses few stops on a short trip and none on a very short one', () => {
    expect(exportStops(straight(5_900))!.waypoints).toHaveLength(2);
    expect(exportStops(straight(400))!.waypoints).toHaveLength(0);
  });

  it('caps stops for long routes and pins an out-and-back at its far end', () => {
    expect(exportStops(SAMPLE_ECO_ROUTE)!.waypoints.length).toBeLessThanOrEqual(MAX_EXPORT_STOPS);
    const s = exportStops(SAMPLE_OPEN_ROAD_DRIVE.route)!;
    expect(s.waypoints.length).toBeGreaterThanOrEqual(3);
  });

  it('gives up on a route without length', () => {
    const p = SAMPLE_TWISTY_DRIVE.route.points[0];
    expect(exportStops({ points: [p], maneuvers: [], lengthM: 0 })).toBeUndefined();
    expect(exportStops({ points: [p, p], maneuvers: [], lengthM: 0 })).toBeUndefined();
    expect(mapsLinksFor({ points: [], maneuvers: [], lengthM: 0 })).toBeUndefined();
  });
});

describe('map URLs', () => {
  const stops = { origin: { lat: 37.123456789, lng: -122.5 }, destination: { lat: 37.3, lng: -122.1 }, waypoints: [{ lat: 37.2, lng: -122.3 }, { lat: 37.25, lng: -122.2 }] };

  it('builds a Google Maps directions URL with pipe-separated waypoints', () => {
    const u = new URL(googleMapsUrl(stops));
    expect(u.origin + u.pathname).toBe('https://www.google.com/maps/dir/');
    expect(u.searchParams.get('api')).toBe('1');
    expect(u.searchParams.get('origin')).toBe('37.12346,-122.5');
    expect(u.searchParams.get('destination')).toBe('37.3,-122.1');
    expect(u.searchParams.get('travelmode')).toBe('driving');
    expect(u.searchParams.get('waypoints')).toBe('37.2,-122.3|37.25,-122.2');
    expect(googleMapsUrl(stops)).toContain('%7C');
    expect(new URL(googleMapsUrl({ ...stops, waypoints: [] })).searchParams.has('waypoints')).toBe(false);
  });

  it('builds an Apple Maps directions URL with one waypoint parameter per stop', () => {
    const u = new URL(appleMapsUrl(stops));
    expect(u.origin + u.pathname).toBe('https://maps.apple.com/directions');
    expect(u.searchParams.get('source')).toBe('37.12346,-122.5');
    expect(u.searchParams.get('destination')).toBe('37.3,-122.1');
    expect(u.searchParams.getAll('waypoint')).toEqual(['37.2,-122.3', '37.25,-122.2']);
    expect(u.searchParams.get('mode')).toBe('driving');
  });

  it('stays well under Google’s 2,048-character limit', () => {
    const links = mapsLinksFor(SAMPLE_TWISTY_DRIVE.route)!;
    expect(links.google.length).toBeLessThan(2_048);
    expect(links.apple.length).toBeLessThan(2_048);
    expect(links.stops).toBe(new URL(links.apple).searchParams.getAll('waypoint').length);
  });
});
