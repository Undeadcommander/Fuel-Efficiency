import { describe, expect, it } from 'vitest';
import { SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_TWISTY_DRIVE } from './fixtures/drives';
import { SAMPLE_ECO_ROUTE } from './fixtures/routes';
import { destination, haversineM, pointAtDistance, withCumulativeDistance } from './geo';
import { appleMapsUrl, directionsToStartLinks, exportStops, exportTurnsM, googleMapsUrl, MAX_EXPORT_STOPS, mapsLinksFor, refineExportStops, startLinksFor, type StopsRouter } from './mapLinks';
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

  it('never returns more than `max` stops, even on a loop that would like at least three', () => {
    const route = SAMPLE_TWISTY_DRIVE.route;
    expect(exportStops(route, 1)!.waypoints.length).toBeLessThanOrEqual(1);
    expect(exportStops(route, 2)!.waypoints.length).toBeLessThanOrEqual(2);
    expect(exportStops(route, 0)!.waypoints).toHaveLength(0);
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

describe('refineExportStops', () => {
  /** A fake map app: drives our route, but shortcuts [from, to] off-route unless a stop sits inside that stretch. */
  const shortcutRouter = (route: ReturnType<typeof straight>, from: number, to: number, opts: { always?: boolean } = {}) => {
    const calls: LatLng[][] = [];
    const router: StopsRouter = async (stops) => {
      calls.push(stops);
      const inside = stops.slice(1, -1).some((s) => {
        const d = route.points.reduce((best, q) => (haversineM(s, q) < haversineM(s, best) ? q : best)).distanceM;
        return d > from + 100 && d < to - 100;
      });
      if (inside && !opts.always) return route.points.map(({ lat, lng }) => ({ lat, lng }));
      const mid = pointAtDistance(route.points, (from + to) / 2);
      return [
        ...route.points.filter((p) => p.distanceM <= from),
        destination(mid, 135, 800), // well off the road
        ...route.points.filter((p) => p.distanceM >= to),
      ].map(({ lat, lng }) => ({ lat, lng }));
    };
    return { router, calls };
  };

  it('adds a stop on a stretch the map app would shortcut, and reports it verified', async () => {
    const r = straight(30_000);
    // The plain export never lands inside 13.2-14.4 km on this route; the fake app shortcuts it.
    const { router, calls } = shortcutRouter(r, 13_200, 14_400);
    const out = (await refineExportStops(r, router))!;
    expect(out.verified).toBe(true);
    expect(out.offRouteM).toBe(0);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(out.checks).toBe(calls.length);
    const ds = out.waypoints.map((w) => r.points.reduce((best, q) => (haversineM(w, q) < haversineM(w, best) ? q : best)).distanceM);
    expect(ds.some((d) => d > 13_300 && d < 14_300)).toBe(true);
    expect(out.waypoints.length).toBeLessThanOrEqual(MAX_EXPORT_STOPS);
    expect([...ds].sort((a, b) => a - b)).toEqual(ds);
  });

  it('reports what it could not fix and stays within the router-call budget', async () => {
    const r = straight(30_000);
    const { router, calls } = shortcutRouter(r, 10_000, 12_000, { always: true });
    const out = (await refineExportStops(r, router, { maxChecks: 4 }))!;
    expect(out.verified).toBe(false);
    expect(out.offRouteM).toBeGreaterThan(1_500);
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(out.waypoints.length).toBeLessThanOrEqual(MAX_EXPORT_STOPS);
  });

  it('still makes its one allowed router check when maxChecks is 1', async () => {
    const route = SAMPLE_TWISTY_DRIVE.route;
    let calls = 0;
    const out = (await refineExportStops(
      route,
      async () => (calls++, route.points.map(({ lat, lng }) => ({ lat, lng }))),
      { maxChecks: 1 },
    ))!;
    expect(calls).toBe(1);
    expect(out.checks).toBe(1);
    expect(out.verified).toBe(true);
  });

  it('falls back to the plain stops, unverified, when the router fails', async () => {
    const r = straight(20_000);
    const out = (await refineExportStops(r, async () => Promise.reject(new Error('down'))))!;
    expect(out.verified).toBe(false);
    expect(out.waypoints).toEqual(exportStops(r)!.waypoints);
    expect(out.checks).toBe(1);
  });

  it('makes no router calls once aborted, and keeps a loop pinned', async () => {
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    const out = (await refineExportStops(SAMPLE_TWISTY_DRIVE.route, async () => (calls++, []), { signal: ac.signal }))!;
    expect(calls).toBe(0);
    expect(out.waypoints.length).toBeGreaterThanOrEqual(3);
  });

  it('keeps every stop on the route when the router follows it, using the plain stop budget', async () => {
    const route = SAMPLE_TWISTY_DRIVE.route;
    const out = (await refineExportStops(route, async () => route.points.map(({ lat, lng }) => ({ lat, lng }))))!;
    expect(out.verified).toBe(true);
    expect(out.waypoints.length).toBe(exportStops(route)!.waypoints.length);
    for (const w of out.waypoints) expect(offRouteM(route, w)).toBeLessThan(30);
  });
});

const man = (type: Maneuver['type'], distanceM: number): Maneuver => ({ type, distanceM, instruction: type, likelyStop: false });
const distOf = (r: ReturnType<typeof straight>, w: LatLng) => r.points.reduce((best, q) => (haversineM(w, q) < haversineM(w, best) ? q : best)).distanceM;

describe('directionsToStartLinks / startLinksFor', () => {
  const start = { lat: 37.123456789, lng: -122.987654321 };
  it('builds Google, Apple and Waze links without an origin', () => {
    const l = directionsToStartLinks(start);
    const g = new URL(l.google);
    expect(g.origin + g.pathname).toBe('https://www.google.com/maps/dir/');
    expect(g.searchParams.get('destination')).toBe('37.12346,-122.98765');
    expect(g.searchParams.get('travelmode')).toBe('driving');
    expect(g.searchParams.has('origin')).toBe(false);
    const a = new URL(l.apple);
    expect(a.origin + a.pathname).toBe('https://maps.apple.com/');
    expect(a.searchParams.get('daddr')).toBe('37.12346,-122.98765');
    expect(a.searchParams.get('dirflg')).toBe('d');
    expect(a.searchParams.has('saddr')).toBe(false);
    const w = new URL(l.waze);
    expect(w.searchParams.get('ll')).toBe('37.12346,-122.98765');
    expect(w.searchParams.get('navigate')).toBe('yes');
  });
  it('uses the first route point, and is undefined for no points', () => {
    const r = straight(1_000);
    expect(startLinksFor(r)).toEqual(directionsToStartLinks(r.points[0]));
    expect(startLinksFor({ points: [] })).toBeUndefined();
  });
});

describe('exportTurnsM', () => {
  it('leaves regular turns unchanged', () => {
    expect(exportTurnsM({ maneuvers: [man('depart', 0), man('turn-right', 200), man('straight', 300), man('arrive', 900)] })).toEqual([200]);
  });
  it('widens merges, exits and roundabouts, clamped to the route', () => {
    const out = exportTurnsM({ maneuvers: [man('merge', 100), man('exit', 5_000), man('roundabout', 9_900)], lengthM: 10_000 });
    expect(out).toEqual(expect.arrayContaining([100, 250, 400, 4_700, 4_850, 5_000, 5_150, 5_300, 9_600, 9_750, 9_900]));
    expect(out.every((d) => d >= 0 && d <= 10_000)).toBe(true);
    expect(out).not.toContain(-50);
    expect(out).not.toContain(10_050);
    expect(new Set(out).size).toBe(out.length);
  });
  it('marks motorway sections every 200 m including the end', () => {
    const out = exportTurnsM({ maneuvers: [], roadSections: [{ kind: 'motorway', startDistanceM: 1_000, endDistanceM: 1_700 }, { kind: 'rural', startDistanceM: 0, endDistanceM: 1_000 }] });
    expect(out).toEqual([1_000, 1_200, 1_400, 1_600, 1_700]);
  });
  it('keeps stops off a motorway span when a non-motorway stretch is in reach, and still places them on an all-motorway route', () => {
    const r = straight(9_000);
    const mixed = exportStops({ ...r, roadSections: [{ kind: 'motorway', startDistanceM: 0, endDistanceM: 2_000 }, { kind: 'urban', startDistanceM: 2_000, endDistanceM: r.lengthM }] })!;
    expect(mixed.waypoints.length).toBeGreaterThan(0);
    const plainStops = exportStops(r)!;
    expect(plainStops.waypoints).toHaveLength(mixed.waypoints.length);
    // Stops whose natural target is on the motorway move off it when the urban part is within reach.
    const moved = mixed.waypoints.map((w) => distOf(r, w));
    expect(moved.some((d, i) => d !== distOf(r, plainStops.waypoints[i]))).toBe(true);
    const all = exportStops({ ...r, roadSections: [{ kind: 'motorway', startDistanceM: 0, endDistanceM: r.lengthM }] })!;
    expect(all.waypoints).toHaveLength(plainStops.waypoints.length);
    expect(all.waypoints.map((w) => distOf(r, w))).toEqual(plainStops.waypoints.map((w) => distOf(r, w)));
  });
  it('caps output at 4,500 on a very long motorway route and keeps real turns', () => {
    const turns = [man('turn-left', 777_000), man('exit', 500_000)];
    const out = exportTurnsM({ maneuvers: turns, lengthM: 2_000_000, roadSections: [{ kind: 'motorway', startDistanceM: 0, endDistanceM: 2_000_000 }] });
    expect(out.length).toBeLessThanOrEqual(4_500);
    for (const d of [777_000, 500_000, 499_700, 500_300]) expect(out).toContain(d);
    expect(out).toEqual([...out].sort((a, b) => a - b));
  });
});
