/**
 * Router integration tests: the real Express app with every upstream
 * (TomTom, OSRM, Open-Meteo, OpenTopoData, Photon, Nominatim) mocked at fetch.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { CIVIC_2020, MODEL3_2022 } from '../../src/shared/fixtures/vehicles';
import { bearingDeg, destination, haversineM } from '../../src/shared/geo';
import { DEFAULT_STYLE, withExhilaration } from '../../src/shared/style';
import type { DrivingStyle, LatLng, RouteRequest, RouteResponse } from '../../src/shared/types';
import { resetElevationState } from '../lib/elevation';
import { resetTomTomUsage, tomtomUsageSummary } from '../lib/tomtomUsage';
import { resetTrafficControlsState, TRAFFIC_CONTROLS_PARTIAL_WARNING, TRAFFIC_CONTROLS_WARNING } from '../lib/trafficControls';

/** Every or only some candidates lost their stop signs/lights: either warning is correct. */
const controlsWarned = (warnings: string[]) => warnings.some((w) => w === TRAFFIC_CONTROLS_WARNING || w === TRAFFIC_CONTROLS_PARTIAL_WARNING);

/** Lets a test make addTrafficControls throw, to prove the route request survives it. */
const tcHooks = vi.hoisted(() => ({ throwNext: false, throwAfterMatchNext: false }));
vi.mock('../lib/trafficControls', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/trafficControls')>();
  return {
    ...mod,
    addTrafficControls: async (...args: Parameters<typeof mod.addTrafficControls>) => {
      if (tcHooks.throwNext) {
        tcHooks.throwNext = false;
        throw new Error('injected traffic-controls failure');
      }
      if (tcHooks.throwAfterMatchNext) {
        // A failure after the controls were matched (e.g. a late step) must not wipe them.
        tcHooks.throwAfterMatchNext = false;
        await mod.addTrafficControls(...args);
        throw new Error('injected late traffic-controls failure');
      }
      return mod.addTrafficControls(...args);
    },
  };
});

const isOverpass = (host: string) => /(^|\.)overpass/.test(host);
import { planRoutes, resetRoutingCaches, validateRouteRequest } from './routing';

const realFetch = globalThis.fetch;
let server: Server;
let base = '';
type Upstream = (url: URL, init?: RequestInit) => Promise<Response> | Response;
let upstream: Upstream;
const calls: Array<{ url: URL; init?: RequestInit }> = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeAll(async () => {
  server = createApp().listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === base) return realFetch(input, init);
    calls.push({ url, init });
    return upstream(url, init);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  server.close();
});

beforeEach(() => {
  calls.length = 0;
  resetElevationState();
  resetTrafficControlsState({ paceMs: 0 });
  resetRoutingCaches();
  delete process.env.TOMTOM_API_KEY;
  delete process.env.MAPILLARY_TOKEN;
  upstream = defaultUpstream();
});
afterEach(() => {
  delete process.env.TOMTOM_API_KEY;
  delete process.env.MAPILLARY_TOKEN;
});

// ---------------------------------------------------------------------------
// Fake providers
// ---------------------------------------------------------------------------

/** Points along a gently curving path, `offsetM` sideways for distinct alternatives. */
function path(a: LatLng, b: LatLng, n: number, offsetM = 0): LatLng[] {
  const out: LatLng[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const p = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
    out.push(offsetM ? destination(p, 90, offsetM * Math.sin(Math.PI * t)) : p);
  }
  return out;
}

const lineLength = (pts: LatLng[]) => pts.slice(1).reduce((s, p, i) => s + haversineM(pts[i], p), 0);

/** Test-only polyline6 encoder (OSRM is asked for geometries=polyline6). */
function encodePolyline6(points: LatLng[]): string {
  let out = '';
  let pLat = 0;
  let pLng = 0;
  const put = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * 1e6);
    const lng = Math.round(p.lng * 1e6);
    put(lat - pLat);
    put(lng - pLng);
    pLat = lat;
    pLng = lng;
  }
  return out;
}

function osrmResponse(coordsParam: string, alternatives: number) {
  const pairs = coordsParam.split(';').map((s) => s.split(',').map(Number));
  const a = { lat: pairs[0][1], lng: pairs[0][0] };
  const b = { lat: pairs.at(-1)![1], lng: pairs.at(-1)![0] };
  const routes = [0, 2500, -3000].slice(0, 1 + alternatives).map((off, k) => {
    const pts = path(a, b, 60, off);
    const segs = pts.slice(1).map((p, i) => haversineM(pts[i], p));
    const total = segs.reduce((s, x) => s + x, 0);
    const speed = k === 0 ? 26 : 18; // motorway-ish vs arterial
    const half = segs.slice(0, 30).reduce((s, x) => s + x, 0);
    return {
      distance: total,
      duration: total / speed + 60,
      geometry: encodePolyline6(pts),
      legs: [
        {
          distance: total,
          duration: total / speed + 60,
          summary: '',
          annotation: { distance: segs, duration: segs.map((d) => d / speed), speed: segs.map(() => speed) },
          steps: [
            { distance: half, duration: half / speed, name: 'Main Street', maneuver: { type: 'depart', location: [a.lng, a.lat], bearing_after: 10 } },
            {
              distance: total - half,
              duration: (total - half) / speed,
              name: k === 0 ? 'Junipero Serra Freeway' : 'Alameda de las Pulgas',
              ref: k === 0 ? 'I 280' : undefined,
              maneuver: { type: k === 0 ? 'on ramp' : 'turn', modifier: 'right', location: [pts[30].lng, pts[30].lat] },
            },
            { distance: 0, duration: 0, name: '', maneuver: { type: 'arrive', location: [b.lng, b.lat] } },
          ],
        },
      ],
    };
  });
  return { code: 'Ok', routes };
}

function tomtomResponse(locations: string, routeType: string, maxAlternatives: number, consumption: boolean) {
  const locs = locations.split(':').map((s) => s.split(',').map(Number));
  const a = { lat: locs[0][0], lng: locs[0][1] };
  const b = { lat: locs.at(-1)![0], lng: locs.at(-1)![1] };
  const offsets = routeType === 'eco' ? [1500] : routeType === 'thrilling' ? [-4000] : [0, 3500, -2200].slice(0, 1 + maxAlternatives);
  return {
    formatVersion: '0.0.12',
    routes: offsets.map((off) => {
      const pts = path(a, b, 50, off);
      const len = lineLength(pts);
      return {
        summary: {
          lengthInMeters: Math.round(len),
          travelTimeInSeconds: Math.round(len / 22) + 180,
          trafficDelayInSeconds: 180,
          trafficLengthInMeters: 1200,
          departureTime: '2026-12-03T17:30:00-08:00',
          arrivalTime: '2026-12-03T18:05:00-08:00',
          noTrafficTravelTimeInSeconds: Math.round(len / 22),
          ...(consumption ? { fuelConsumptionInLiters: 1.4 } : {}),
        },
        legs: [{ points: pts.map((p) => ({ latitude: p.lat, longitude: p.lng })) }],
        sections: [
          { startPointIndex: 0, endPointIndex: 50, sectionType: 'TRAVEL_MODE' },
          { startPointIndex: 10, endPointIndex: 40, sectionType: 'MOTORWAY' },
          { startPointIndex: 0, endPointIndex: 10, sectionType: 'URBAN' },
          { startPointIndex: 20, endPointIndex: 26, sectionType: 'TRAFFIC', simpleCategory: 'JAM', magnitudeOfDelay: 2, delayInSeconds: 180, effectiveSpeedInKmh: 24 },
          { startPointIndex: 10, endPointIndex: 40, sectionType: 'SPEED_LIMIT', maxSpeedLimitInKmh: 104.607 },
          { startPointIndex: 10, endPointIndex: 40, sectionType: 'IMPORTANT_ROAD_STRETCH', importantRoadStretchIndex: 0, roadNumbers: [{ text: off === 0 ? 'US-101' : off > 0 ? 'I-280' : 'CA-35' }] },
        ],
        guidance: {
          instructions: [
            { routeOffsetInMeters: 0, pointIndex: 0, instructionType: 'LOCATION_DEPARTURE', maneuver: 'DEPART', street: 'University Ave', message: 'Leave from University Ave' },
            { routeOffsetInMeters: 2000, pointIndex: 10, instructionType: 'TURN', maneuver: 'ENTER_MOTORWAY', roadNumbers: ['US-101'], message: 'Take the motorway' },
            { routeOffsetInMeters: Math.round(len), pointIndex: 50, instructionType: 'LOCATION_ARRIVAL', maneuver: 'ARRIVE', message: 'You have arrived' },
          ],
        },
      };
    }),
  };
}

function defaultUpstream(): Upstream {
  return (url) => {
    if (url.hostname === 'router.project-osrm.org') {
      const coords = decodeURIComponent(url.pathname.split('/driving/')[1]);
      return json(osrmResponse(coords, Number(url.searchParams.get('alternatives') ?? 0)));
    }
    if (url.hostname === 'api.open-meteo.com') {
      const n = url.searchParams.get('latitude')!.split(',').length;
      return json({ elevation: Array.from({ length: n }, (_, i) => 20 + (i % 10)) });
    }
    if (url.hostname === 'api.tomtom.com' && url.pathname.includes('/calculateRoute/')) {
      const locations = decodeURIComponent(url.pathname.split('/calculateRoute/')[1].split('/')[0]);
      return json(
        tomtomResponse(
          locations,
          url.searchParams.get('routeType')!,
          Number(url.searchParams.get('maxAlternatives') ?? 0),
          url.searchParams.has('constantSpeedConsumptionInLitersPerHundredkm'),
        ),
      );
    }
    if (url.hostname === 'photon.komoot.io' && url.pathname === '/api/') {
      return json({
        features: [
          { geometry: { coordinates: [-79.38, 43.65] }, properties: { osm_id: 1, osm_type: 'R', osm_key: 'place', type: 'city', name: 'Toronto', state: 'Ontario', countrycode: 'CA' } },
          { geometry: { coordinates: [-80.6, 40.47] }, properties: { osm_id: 2, osm_type: 'R', osm_key: 'place', type: 'city', name: 'Toronto', state: 'Ohio', countrycode: 'US' } },
        ],
      });
    }
    if (url.hostname === 'photon.komoot.io' && url.pathname === '/reverse') {
      return json({ features: [{ properties: { name: 'Middlefield Road', city: 'Palo Alto', state: 'California', postcode: '94301', countrycode: 'US', type: 'street' } }] });
    }
    if (isOverpass(url.hostname)) {
      return json({ elements: [] });
    }
    return new Response('not mocked', { status: 599 });
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PALO_ALTO = { lat: 37.4419, lng: -122.143 };
const SAN_MATEO = { lat: 37.5507, lng: -122.3138 };
let jitter = 0;
/** Unique coordinates per test so the server's route cache never answers. */
const fresh = (p: LatLng) => ({ lat: p.lat + (++jitter % 50) * 1e-5, lng: p.lng });

function request(overrides: Partial<RouteRequest> = {}): RouteRequest {
  return { waypoints: [fresh(PALO_ALTO), fresh(SAN_MATEO)], vehicle: CIVIC_2020, style: DEFAULT_STYLE, ...overrides };
}

async function postRoutes(body: unknown) {
  const res = await realFetch(`${base}/api/routes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as RouteResponse & { code?: string; error?: string } };
}

function expectWellFormed(r: RouteResponse) {
  expect(r.candidates.length).toBeGreaterThan(0);
  const ids = new Set(r.candidates.map((c) => c.id));
  expect(ids.size).toBe(r.candidates.length);
  for (const c of r.candidates) {
    expect(c.points.length).toBeGreaterThan(10);
    expect(c.points.at(-1)!.distanceM).toBeCloseTo(c.lengthM, 6);
    expect(c.speedLimits[0].startDistanceM).toBe(0);
    expect(c.speedLimits.at(-1)!.endDistanceM).toBeCloseTo(c.lengthM, 6);
    expect(c.maneuvers.at(-1)!.type).toBe('arrive');
    expect(c.travelTimeS).toBeGreaterThanOrEqual(c.noTrafficTravelTimeS);
    expect(c.label).toBeTruthy();
    expect(c.points.every((p) => p.elevationM !== undefined)).toBe(true);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('validateRouteRequest', () => {
  it('rejects non-US points with OUTSIDE_US and names the point', () => {
    const v = validateRouteRequest(request({ waypoints: [{ lat: 42.33, lng: -83.05 }, { lat: 42.3, lng: -83.03 }] }));
    expect(v).toMatchObject({ ok: false, status: 400, code: 'OUTSIDE_US' });
    expect(!v.ok && v.error).toMatch(/destination/i);
    const f = validateRouteRequest(request({ fixedPath: [PALO_ALTO, { lat: 49.28, lng: -123.12 }] }));
    expect(f).toMatchObject({ ok: false, code: 'OUTSIDE_US' });
  });

  it('rejects malformed input with BAD_REQUEST', () => {
    expect(validateRouteRequest(undefined)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(validateRouteRequest({ waypoints: [PALO_ALTO] })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(validateRouteRequest({ waypoints: [PALO_ALTO, { lat: 'x', lng: 1 }] })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(validateRouteRequest(request({ departAt: 'tomorrow-ish' }))).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('treats past departures as "now" with a note and keeps future ones', () => {
    const now = new Date('2026-12-03T12:00:00Z');
    const past = validateRouteRequest(request({ departAt: '2026-12-03T10:00:00Z' }), now);
    expect(past.ok && past.value.departAt).toBeUndefined();
    expect(past.ok && past.value.notes[0]).toMatch(/past/);
    const future = validateRouteRequest(request({ departAt: '2026-12-03T18:00:00Z' }), now);
    expect(future.ok && future.value.departAt).toBe('2026-12-03T18:00:00.000Z');
  });
});

describe('POST /api/routes without a TomTom key', () => {
  it('uses OSRM + simulated traffic + elevation and explains it', async () => {
    const { status, body } = await postRoutes(request());
    expect(status).toBe(200);
    expect(body.trafficSource).toBe('simulated');
    expect(body.warnings.join(' ')).toMatch(/no TomTom API key/);
    expectWellFormed(body);
    expect(body.candidates.every((c) => c.dataSource === 'simulated')).toBe(true);
    expect(body.candidates.map((c) => c.flavor)).toContain('fastest');
    expect(body.candidates[0].label).toMatch(/^Via /);
    expect(calls.some((c) => c.url.hostname === 'api.tomtom.com')).toBe(false);
    const osrm = calls.find((c) => c.url.hostname === 'router.project-osrm.org')!;
    expect(osrm.init?.headers).toMatchObject({ 'User-Agent': expect.stringMatching(/^ThrottleCoach\//) });
  });

  it('falls back to a synthetic estimate when OSRM is down, and never crashes', async () => {
    const base = defaultUpstream();
    upstream = (url, init) => (url.hostname === 'router.project-osrm.org' ? new Response('down', { status: 503 }) : base(url, init));
    const { status, body } = await postRoutes(request({ waypoints: [fresh(PALO_ALTO), fresh({ lat: 37.49, lng: -122.23 }), fresh(SAN_MATEO)] }));
    expect(status).toBe(200);
    expect(body.warnings.join(' ')).toMatch(/straight-line estimate/);
    expectWellFormed(body);
    expect(body.candidates[0].maneuvers.some((m) => m.type === 'waypoint')).toBe(true);
    expect(body.candidates[0].trafficControls).toBeUndefined();
    expect(calls.some((c) => c.url.hostname.includes('overpass'))).toBe(false);
  });

  it('snaps a destination away from roads to the nearest road instead of drawing a straight line', async () => {
    const base = defaultUpstream();
    let refused = false;
    upstream = (url, init) => {
      if (url.hostname === 'router.project-osrm.org' && url.pathname.startsWith('/route/') && !refused) {
        refused = true;
        return json({ code: 'NoRoute', message: 'Impossible route between points' }, 400);
      }
      if (url.hostname === 'router.project-osrm.org' && url.pathname.startsWith('/nearest/')) {
        const [lng, lat] = decodeURIComponent(url.pathname.split('/driving/')[1]).split(',').map(Number);
        return json({ code: 'Ok', waypoints: [{ location: [lng + 0.0004, lat], distance: 35 }] });
      }
      return base(url, init);
    };
    const { status, body } = await postRoutes(request());
    expect(status).toBe(200);
    expect(body.warnings.join(' ')).not.toMatch(/straight-line estimate/);
    expect(body.warnings.join(' ')).toMatch(/nearest road/);
    expectWellFormed(body);
    expect(calls.filter((c) => c.url.pathname.startsWith('/nearest/'))).toHaveLength(2);
    // Real roads again, so they are looked up for stop signs and lights.
    expect(calls.some((c) => isOverpass(c.url.hostname))).toBe(true);
    expect(body.candidates.every((c) => Array.isArray(c.trafficControls))).toBe(true);
  });

  it('still snaps the off-road end when the nearest-road lookup fails for the other end', async () => {
    const base = defaultUpstream();
    let refused = false;
    let nearest = 0;
    upstream = (url, init) => {
      if (url.hostname === 'router.project-osrm.org' && url.pathname.startsWith('/route/') && !refused) {
        refused = true;
        return json({ code: 'NoRoute', message: 'Impossible route between points' }, 400);
      }
      if (url.hostname === 'router.project-osrm.org' && url.pathname.startsWith('/nearest/')) {
        if (++nearest === 1) return new Response('down', { status: 503 });
        const [lng, lat] = decodeURIComponent(url.pathname.split('/driving/')[1]).split(',').map(Number);
        return json({ code: 'Ok', waypoints: [{ location: [lng + 0.0004, lat], distance: 35 }] });
      }
      return base(url, init);
    };
    const { status, body } = await postRoutes(request());
    expect(status).toBe(200);
    expect(body.warnings.join(' ')).not.toMatch(/straight-line estimate/);
    expect(body.warnings.join(' ')).toMatch(/nearest road/);
    expectWellFormed(body);
  });

  it('refuses a nearest-road snap that moves the point too far, keeping the labeled straight-line fallback', async () => {
    const base = defaultUpstream();
    upstream = (url, init) => {
      if (url.hostname === 'router.project-osrm.org' && url.pathname.startsWith('/route/')) {
        return json({ code: 'NoRoute', message: 'Impossible route between points' }, 400);
      }
      if (url.hostname === 'router.project-osrm.org' && url.pathname.startsWith('/nearest/')) {
        const [lng, lat] = decodeURIComponent(url.pathname.split('/driving/')[1]).split(',').map(Number);
        return json({ code: 'Ok', waypoints: [{ location: [lng + 0.25, lat], distance: 22_000 }] });
      }
      return base(url, init);
    };
    const { status, body } = await postRoutes(request());
    expect(status).toBe(200);
    expect(body.warnings.join(' ')).toMatch(/straight-line estimate/);
    expect(body.warnings.join(' ')).not.toMatch(/nearest road/);
    expectWellFormed(body);
  });

  it('reports missing elevation as a warning instead of failing', async () => {
    const base = defaultUpstream();
    upstream = (url, init) =>
      url.hostname === 'api.open-meteo.com' || url.hostname === 'api.opentopodata.org' ? new Response('{}', { status: 500 }) : base(url, init);
    const { status, body } = await postRoutes(request());
    expect(status).toBe(200);
    expect(body.warnings.join(' ')).toMatch(/Elevation data is unavailable/);
    expect(body.candidates[0].points.some((p) => p.elevationM !== undefined)).toBe(false);
  });

  it('populates trafficControls from Overpass and warns without failing when Overpass is down', async () => {
    const a = fresh(PALO_ALTO);
    const b = fresh(SAN_MATEO);
    // In osrmResponse, alternative k=1 (offset 2500 m, 18 m/s) is non-motorway and its turn-right at pts[30] starts with likelyStop=false.
    const pts = path(a, b, 60, 2500);
    const sigPt = pts[15];
    const stopPt = pts[30];
    const base = defaultUpstream();
    upstream = (url, init) => {
      if (isOverpass(url.hostname)) {
        return json({
          elements: [
            { type: 'node', id: 1001, lat: sigPt.lat, lon: sigPt.lng, tags: { highway: 'traffic_signals' } },
            {
              type: 'way',
              id: 2001,
              nodes: [1000, 1001, 1002],
              geometry: [
                { lat: pts[14].lat, lon: pts[14].lng },
                { lat: sigPt.lat, lon: sigPt.lng },
                { lat: pts[16].lat, lon: pts[16].lng },
              ],
              tags: { highway: 'secondary', name: 'El Camino Real' },
            },
            {
              type: 'way',
              id: 2002,
              nodes: [1010, 1001, 1011],
              geometry: [
                { lat: sigPt.lat, lon: sigPt.lng - 0.001 },
                { lat: sigPt.lat, lon: sigPt.lng },
                { lat: sigPt.lat, lon: sigPt.lng + 0.001 },
              ],
              tags: { highway: 'residential', name: 'Page Mill Road' },
            },
            { type: 'node', id: 1003, lat: stopPt.lat, lon: stopPt.lng, tags: { highway: 'stop' } },
            {
              type: 'way',
              id: 2003,
              nodes: [1002, 1003, 1004],
              geometry: [
                { lat: pts[29].lat, lon: pts[29].lng },
                { lat: stopPt.lat, lon: stopPt.lng },
                { lat: pts[31].lat, lon: pts[31].lng },
              ],
              tags: { highway: 'residential', name: 'Alameda de las Pulgas' },
            },
          ],
        });
      }
      return base(url, init);
    };
    const ok = await postRoutes(request({ waypoints: [a, b] }));
    expect(ok.status).toBe(200);
    const arterial = ok.body.candidates.find((c) => c.id === 'osm-1')!;
    expect(arterial.trafficControls).toEqual([
      expect.objectContaining({ kind: 'signal', crossStreet: 'Page Mill Rd' }),
      expect.objectContaining({ kind: 'stop-sign' }),
    ]);
    expect(arterial.maneuvers.find((m) => m.type === 'turn-right')?.likelyStop).toBe(true);

    resetTrafficControlsState({ paceMs: 0 });
    upstream = (url, init) =>
      isOverpass(url.hostname)
        ? new Response('overloaded', { status: 504 })
        : base(url, init);
    const v = validateRouteRequest(request());
    if (!v.ok) throw new Error('expected valid request');
    const degraded = await planRoutes(v.value, new AbortController().signal);
    expect(degraded.warnings.join(' ')).toMatch(/Stop signs and traffic lights could not be loaded/);
    expect(degraded.candidates.find((c) => c.id === 'osm-1')?.trafficControls).toBeUndefined();
    expect(degraded.candidates.find((c) => c.id === 'osm-2')?.trafficControls).toBeUndefined();
  });

  it('still answers with a warning when the traffic-controls stage throws', async () => {
    tcHooks.throwNext = true;
    const v = validateRouteRequest(request());
    if (!v.ok) throw new Error('expected valid request');
    const body = await planRoutes(v.value, new AbortController().signal);
    expect(body.warnings).toContain(TRAFFIC_CONTROLS_WARNING);
    expect(body.candidates.every((c) => c.trafficControls === undefined)).toBe(true);
  });

  it('keeps controls already matched when the traffic-controls stage throws afterwards', async () => {
    tcHooks.throwAfterMatchNext = true;
    const v = validateRouteRequest(request());
    if (!v.ok) throw new Error('expected valid request');
    const body = await planRoutes(v.value, new AbortController().signal);
    expect(body.candidates.every((c) => Array.isArray(c.trafficControls))).toBe(true); // was: all wiped
    expect(body.warnings).toContain(TRAFFIC_CONTROLS_PARTIAL_WARNING);
  });

  it('treats an Overpass timed-out remark (HTTP 200) as a failure: warning, nothing cached', async () => {
    const base = defaultUpstream();
    upstream = (url, init) =>
      isOverpass(url.hostname)
        ? json({ elements: [], remark: 'runtime error: Query timed out in "query" at line 3 after 8 seconds.' })
        : base(url, init);
    const v = validateRouteRequest(request());
    if (!v.ok) throw new Error('expected valid request');
    const out = await planRoutes(v.value, new AbortController().signal);
    expect(controlsWarned(out.warnings)).toBe(true);
    expect(out.candidates.some((c) => c.trafficControls === undefined)).toBe(true);
  });

  it('a hung Overpass costs ~6 s once elevation is done, and up to elevation time (<= 8 s) while it runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const base = defaultUpstream();
      let elevationDelay = 0;
      upstream = (url, init) => {
        if (isOverpass(url.hostname)) {
          return new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }),
          );
        }
        if (url.hostname === 'api.open-meteo.com' && elevationDelay) {
          const delay = elevationDelay;
          elevationDelay = 0; // only the first batch is slow, so elevation ends at ~6.5 s
          return new Promise<Response>((r) => setTimeout(() => r(base(url, init) as Response), delay));
        }
        return base(url, init);
      };
      const run = async () => {
        const v = validateRouteRequest(request());
        if (!v.ok) throw new Error('expected valid request');
        const start = Date.now();
        let done = false;
        const p = planRoutes(v.value, new AbortController().signal).finally(() => (done = true));
        for (let i = 0; i < 2_000 && !done; i++) await vi.advanceTimersByTimeAsync(25);
        return { out: await p, ms: Date.now() - start };
      };
      const fast = await run();
      expect(controlsWarned(fast.out.warnings)).toBe(true);
      expect(fast.ms).toBeGreaterThanOrEqual(6_000);
      expect(fast.ms).toBeLessThan(6_200);

      resetTrafficControlsState({ paceMs: 0 });
      resetElevationState();
      elevationDelay = 6_500;
      const slowElevation = await run();
      expect(slowElevation.ms).toBeGreaterThanOrEqual(6_500);
      expect(slowElevation.ms).toBeLessThan(6_700);
      console.info('[planRoutes with hung Overpass, fake clock]', JSON.stringify({ elevationDone: fast.ms, elevation6500ms: slowElevation.ms }));
    } finally {
      resetTrafficControlsState({ paceMs: 0 });
      vi.useRealTimers();
    }
  });

  it('returns OUTSIDE_US for a Canadian destination', async () => {
    const { status, body } = await postRoutes(request({ waypoints: [{ lat: 42.3314, lng: -83.0458 }, { lat: 42.3, lng: -83.03 }] }));
    expect(status).toBe(400);
    expect(body.code).toBe('OUTSIDE_US');
    expect(calls).toHaveLength(0);
  });
});

describe('POST /api/routes with TomTom', () => {
  beforeEach(() => {
    process.env.TOMTOM_API_KEY = 'test-secret-key';
  });

  it('?stream=1 streams each candidate as NDJSON before the final answer', async () => {
    const res = await realFetch(`${base}/api/routes?stream=1&enrich=none&compact=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request({ style: withExhilaration(DEFAULT_STYLE, 80) })),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/ndjson/);
    const lines = (await res.text())
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; candidate?: { id: string }; response?: { candidates: Array<{ id: string }> } });
    const streamed = lines.filter((l) => l.type === 'candidate');
    expect(streamed.length).toBeGreaterThan(0);
    expect(lines.at(-1)!.type).toBe('done');
    expect(lines.slice(0, -1).every((l) => l.type === 'candidate')).toBe(true);
    const finalIds = new Set(lines.at(-1)!.response!.candidates.map((c) => c.id));
    // Every final route was streamed first (streaming can include routes that de-duplication later drops).
    for (const id of finalIds) expect(streamed.map((l) => l.candidate!.id)).toContain(id);
    expect(JSON.stringify(lines)).not.toContain('test-secret-key');
  });

  it('?stream=1 still answers plain JSON with a status when planning fails before any candidate', async () => {
    const res = await realFetch(`${base}/api/routes?stream=1&enrich=none`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ waypoints: [] }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/json/);
  });

  it('never answers one user from another user’s TomTom result (no shared cache, TomTom terms §11.4)', async () => {
    const req = request();
    expect((await postRoutes(req)).status).toBe(200);
    const after1 = calls.filter((c) => c.url.pathname.includes('/calculateRoute/')).length;
    expect((await postRoutes(req)).status).toBe(200);
    const after2 = calls.filter((c) => c.url.pathname.includes('/calculateRoute/')).length;
    expect(after1).toBeGreaterThan(0);
    expect(after2).toBe(after1 * 2);
  });

  it('requests eco, fastest (+alternatives) and thrilling with traffic, sections and the consumption model', async () => {
    const { status, body } = await postRoutes(request({ style: withExhilaration(DEFAULT_STYLE, 80) }));
    expect(status).toBe(200);
    expect(body.trafficSource).toBe('tomtom-live');
    expectWellFormed(body);
    expect(JSON.stringify(body)).not.toContain('test-secret-key');

    const tt = calls.filter((c) => c.url.pathname.includes('/routing/1/calculateRoute/'));
    expect(tt.map((c) => c.url.searchParams.get('routeType')).sort()).toEqual(['eco', 'fastest', 'thrilling']);
    // `fastest` (with alternatives, the slowest call) goes out first; the FIFO pacer keeps that order.
    expect(tt.map((c) => c.url.searchParams.get('routeType'))).toEqual(['fastest', 'eco', 'thrilling']);
    for (const c of tt) {
      const q = c.url.searchParams;
      expect(q.get('key')).toBe('test-secret-key');
      expect(q.get('traffic')).toBe('true');
      expect(q.get('computeTravelTimeFor')).toBe('all');
      expect(q.get('instructionsType')).toBe('text');
      expect(q.getAll('sectionType')).toEqual(expect.arrayContaining(['traffic', 'speedLimit', 'motorway', 'urban', 'toll']));
      expect(q.get('vehicleEngineType')).toBe('combustion');
      expect(q.get('constantSpeedConsumptionInLitersPerHundredkm')).toMatch(/^\d+,[\d.]+(:\d+,[\d.]+)+$/);
      expect(q.has('departAt')).toBe(false);
    }
    const thrilling = tt.find((c) => c.url.searchParams.get('routeType') === 'thrilling')!.url.searchParams;
    expect(thrilling.get('hilliness')).toBe('high');
    expect(thrilling.get('windingness')).toBe('high');
    expect(tt.find((c) => c.url.searchParams.get('routeType') === 'fastest')!.url.searchParams.get('maxAlternatives')).toBe('2');

    const flavors = body.candidates.map((c) => c.flavor);
    expect(flavors).toEqual(expect.arrayContaining(['eco', 'fastest', 'thrilling']));
    expect(body.candidates.every((c) => c.dataSource === 'tomtom')).toBe(true);
    const eco = body.candidates.find((c) => c.flavor === 'eco')!;
    expect(eco.providerFuelEstimate?.liters).toBe(1.4);
    expect(eco.traffic[0]).toMatchObject({ severity: 'queuing', delaySeconds: 180 });
    expect(new Set(body.candidates.map((c) => c.label)).size).toBe(body.candidates.length);
  });

  it('skips the thrilling call for Hypermiler/Eco styles: 2 TomTom calls per plan, not 3', async () => {
    for (const exhilaration of [0, 25, 49]) {
      calls.length = 0;
      const { status, body } = await postRoutes(request({ style: withExhilaration(DEFAULT_STYLE, exhilaration) }));
      expect(status).toBe(200);
      const tt = calls.filter((c) => c.url.pathname.includes('/routing/1/calculateRoute/'));
      expect(tt.map((c) => c.url.searchParams.get('routeType')).sort()).toEqual(['eco', 'fastest']);
      expect(body.candidates.some((c) => c.flavor === 'thrilling')).toBe(false);
      // Alternatives still give eco/balanced drivers real choices.
      expect(body.candidates.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('counts every TomTom call per anonymous user per day (no raw IPs) for /api/usage and the log line', async () => {
    resetTomTomUsage();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      calls.length = 0;
      expect((await postRoutes(request())).status).toBe(200);
      expect((await postRoutes(request({ style: withExhilaration(DEFAULT_STYLE, 80) }))).status).toBe(200);
      const made = calls.filter((c) => c.url.hostname === 'api.tomtom.com').length;
      expect(made).toBe(5);
      const usage = tomtomUsageSummary();
      expect(usage.callsToday).toBe(made);
      expect(usage.totals.routing).toBe(made);
      expect(usage.activeUsers).toBe(1);
      const [user] = usage.callsPerUser;
      expect(user).toMatchObject({ calls: 5, routing: 5 });
      expect(user.user).toHaveLength(10);
      expect(user.user).not.toBe('unknown');
      const lines = info.mock.calls.map((a) => String(a[0])).filter((l) => l.startsWith('[tomtom] call'));
      expect(lines).toHaveLength(5);
      expect(lines[4]).toContain(`user=${user.user} userCallsToday=5 totalCallsToday=5 activeUsers=1 budget=2500`);
      expect(lines.join(' ')).not.toMatch(/127\.0\.0\.1|::1|test-secret-key/);
    } finally {
      info.mockRestore();
    }
  });

  it('requests the thrilling route from Balanced up (normal), and for "prefer twisty roads" at any level (high)', async () => {
    const thrillingQuery = async (style: DrivingStyle) => {
      calls.length = 0;
      expect((await postRoutes(request({ style }))).status).toBe(200);
      const tt = calls.filter((c) => c.url.pathname.includes('/routing/1/calculateRoute/'));
      expect(tt).toHaveLength(3);
      return tt.find((c) => c.url.searchParams.get('routeType') === 'thrilling')!.url.searchParams;
    };
    expect((await thrillingQuery(withExhilaration(DEFAULT_STYLE, 50))).get('hilliness')).toBe('normal');
    const twisty = { ...DEFAULT_STYLE, exhilaration: 0, preferences: { ...DEFAULT_STYLE.preferences, preferTwistyRoads: true } };
    expect((await thrillingQuery(twisty)).get('windingness')).toBe('high');
  });

  it('uses predicted traffic and the electric model for a future EV trip, honoring avoid prefs', async () => {
    const departAt = new Date(Date.now() + 3 * 3600_000).toISOString();
    const style = { ...DEFAULT_STYLE, preferences: { ...DEFAULT_STYLE.preferences, avoidHighways: true, avoidTolls: true } };
    const { body } = await postRoutes(request({ vehicle: MODEL3_2022, departAt, style }));
    expect(body.trafficSource).toBe('tomtom-predicted');
    const q = calls.find((c) => c.url.pathname.includes('/calculateRoute/'))!.url.searchParams;
    expect(q.get('departAt')).toBe(departAt.replace(/\.\d{3}Z$/, 'Z'));
    expect(q.get('vehicleEngineType')).toBe('electric');
    expect(q.has('constantSpeedConsumptionInkWhPerHundredkm')).toBe(true);
    expect(q.getAll('avoid').sort()).toEqual(['borderCrossings', 'motorways', 'tollRoads']);
  });

  it('retries without the consumption model when TomTom rejects it', async () => {
    const base = defaultUpstream();
    upstream = (url, init) =>
      url.searchParams.has('constantSpeedConsumptionInLitersPerHundredkm')
        ? json({ detailedError: { code: 'BAD_INPUT', message: 'Invalid consumption model' } }, 400)
        : base(url, init);
    const { status, body } = await postRoutes(request());
    expect(status).toBe(200);
    expect(body.trafficSource).toBe('tomtom-live');
    expect(body.warnings.join(' ')).toMatch(/consumption model/);
    expect(body.candidates.every((c) => c.providerFuelEstimate === undefined)).toBe(true);
  });

  it('falls back to OSRM + simulated traffic when TomTom is down', async () => {
    const base = defaultUpstream();
    upstream = (url, init) => (url.hostname === 'api.tomtom.com' ? new Response('', { status: 503 }) : base(url, init));
    const { status, body } = await postRoutes(request());
    expect(status).toBe(200);
    expect(body.trafficSource).toBe('simulated');
    expect(body.warnings.join(' ')).toMatch(/TomTom is unavailable/);
    expectWellFormed(body);
  });

  it('answers 422 NO_ROUTE when TomTom says a point is off the road network', async () => {
    const base = defaultUpstream();
    upstream = (url, init) =>
      url.hostname === 'api.tomtom.com'
        ? json({ detailedError: { code: 'MAP_MATCHING_FAILURE', message: 'Engine error while executing route request: MAP_MATCHING_FAILURE: Destination (37.5, -122.3)' } }, 400)
        : base(url, init);
    const { status, body } = await postRoutes(request());
    expect(status).toBe(422);
    expect(body.code).toBe('NO_ROUTE');
    expect(body.error).toMatch(/destination/i);
  });

  it('follows a fixed path with supporting points (POST) and a single "fixed" candidate', async () => {
    const fixedPath = path(fresh(PALO_ALTO), SAN_MATEO, 300, 800);
    const { status, body } = await postRoutes(request({ fixedPath }));
    expect(status).toBe(200);
    expect(body.candidates).toHaveLength(1);
    expect(body.candidates[0].flavor).toBe('fixed');
    expect(body.candidates[0].label).toMatch(/^Your route/);
    const post = calls.find((c) => c.init?.method === 'POST')!;
    const sent = JSON.parse(String(post.init!.body)) as { supportingPoints: Array<{ latitude: number; longitude: number }> };
    expect(sent.supportingPoints.length).toBeGreaterThan(2);
    expect(sent.supportingPoints.length).toBeLessThanOrEqual(1500);
    expect(sent.supportingPoints[0]).toEqual({ latitude: expect.any(Number), longitude: expect.any(Number) });
  });
});

// ---------------------------------------------------------------------------
// Per-light signal estimates and "No turn on red"
// ---------------------------------------------------------------------------

const MAPILLARY_SECRET = 'MLY|route-test-secret-token-9876543210';
const TIMES_SQUARE = { lat: 40.758, lng: -73.9855 };
const CENTRAL_PARK = { lat: 40.79, lng: -73.96 };
let tripSeq = 0;
/** Offsets a trip by a fresh, unique amount (> fresh()'s <= 5e-4 range) so the server's route cache never answers. */
const uniq = (p: LatLng): LatLng => ({ lat: p.lat + 0.001 + ++tripSeq * 0.0003, lng: p.lng });

type ControlSpec = { i: number; id: number; tags: Record<string, string>; cross?: boolean };

/** Overpass JSON placing one control per spec on the route vertex `pts[i]`, each on its own street way. */
function overpassFor(pts: LatLng[], specs: ControlSpec[]) {
  const ll = (p: LatLng) => ({ lat: p.lat, lon: p.lng });
  const elements: unknown[] = [];
  for (const s of specs) {
    const p = pts[s.i];
    elements.push({ type: 'node', id: s.id, lat: p.lat, lon: p.lng, tags: s.tags });
    elements.push({
      type: 'way',
      id: s.id * 10,
      nodes: [s.id * 10 + 1, s.id, s.id * 10 + 2],
      geometry: [ll(pts[s.i - 1]), ll(p), ll(pts[s.i + 1])],
      tags: { highway: s.tags.highway === 'stop' ? 'residential' : 'secondary', name: 'El Camino Real', lanes: '4' },
    });
    if (s.cross) {
      elements.push({
        type: 'way',
        id: s.id * 10 + 3,
        nodes: [s.id * 10 + 4, s.id, s.id * 10 + 5],
        geometry: [{ lat: p.lat, lon: p.lng - 0.001 }, ll(p), { lat: p.lat, lon: p.lng + 0.001 }],
        tags: { highway: 'residential', name: 'Page Mill Road' },
      });
    }
  }
  return { elements };
}

const SIGNAL_TAGS = { highway: 'traffic_signals' };
const PED_TAGS = { highway: 'crossing', crossing: 'traffic_signals' };
const STOP_TAGS = { highway: 'stop' };

function spyOnConsole() {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  return {
    text: () =>
      spies
        .flatMap((s) => s.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')))
        .join('\n'),
    restore: () => spies.forEach((s) => s.mockRestore()),
  };
}

/**
 * Gives each test its own app instance: /api/routes is rate limited per client (burst 10), and the shared
 * server above has already spent most of that budget on the earlier tests of this file.
 */
function useFreshServer() {
  let own: Server | undefined;
  let saved = '';
  beforeEach(async () => {
    saved = base;
    own = createApp().listen(0);
    await new Promise<void>((r) => own!.once('listening', () => r()));
    base = `http://127.0.0.1:${(own.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    base = saved;
    own?.closeAllConnections();
    own?.close();
  });
}

describe('POST /api/routes: per-light signal estimates', () => {
  useFreshServer();

  it('OSRM path: signals and pedestrian signals get an estimate; stop signs do not', async () => {
    const a = uniq(PALO_ALTO);
    const b = uniq(SAN_MATEO);
    const pts = path(a, b, 60, 2500); // the arterial alternative (osm-1)
    const base = defaultUpstream();
    const overpass = overpassFor(pts, [
      { i: 12, id: 5001, tags: SIGNAL_TAGS, cross: true },
      { i: 20, id: 5002, tags: PED_TAGS },
      { i: 40, id: 5003, tags: STOP_TAGS },
    ]);
    upstream = (url, init) => (isOverpass(url.hostname) ? json(overpass) : base(url, init));
    const { status, body } = await postRoutes(request({ waypoints: [a, b] }));
    expect(status).toBe(200);
    const arterial = body.candidates.find((c) => c.id === 'osm-1')!;
    expect(arterial.trafficControls!.map((c) => c.kind)).toEqual(['signal', 'pedestrian-signal', 'stop-sign']);
    const [signal, ped, stop] = arterial.trafficControls!;
    expect(signal.estimate).toEqual({
      redChance: expect.any(Number),
      waitS: expect.any(Number),
      basis: expect.any(Array),
      sources: expect.arrayContaining(['osm']),
    });
    expect(signal.estimate!.redChance).toBeGreaterThanOrEqual(0.05);
    expect(signal.estimate!.redChance).toBeLessThanOrEqual(0.9);
    expect(signal.estimate!.waitS).toBeGreaterThanOrEqual(5);
    expect(signal.estimate!.waitS).toBeLessThanOrEqual(120);
    expect(signal.estimate!.basis.length).toBeGreaterThanOrEqual(1);
    expect(signal.estimate!.basis.length).toBeLessThanOrEqual(3);
    expect(ped.estimate).toMatchObject({ sources: ['osm'] });
    expect(ped.estimate!.redChance).toBeLessThanOrEqual(0.25);
    expect(ped.estimate!.waitS).toBeGreaterThanOrEqual(10);
    expect(ped.estimate!.waitS).toBeLessThanOrEqual(20);
    expect(stop.kind).toBe('stop-sign');
    expect(stop.estimate).toBeUndefined();
    expect('estimate' in stop).toBe(false);
    // The OSM way/crossing features reached the model (primary/secondary vs residential crossing).
    expect(signal.estimate!.basis.join(' ')).toMatch(/arterial|intersection|approach|street/);
    // No token configured: no Mapillary call, right-on-red rule unknown outside NYC.
    expect(calls.some((c) => c.url.hostname === 'graph.mapillary.com')).toBe(false);
    expect(signal.turnOnRed).toBeUndefined();
  });

  it('TomTom path: signals and pedestrian signals get an estimate; stop signs do not', async () => {
    process.env.TOMTOM_API_KEY = 'test-secret-key';
    const a = uniq(PALO_ALTO);
    const b = uniq(SAN_MATEO);
    const pts = path(a, b, 50, 1500); // eco candidate; vertices 10-40 are MOTORWAY, so stay on urban stretches
    const base = defaultUpstream();
    const overpass = overpassFor(pts, [
      { i: 3, id: 6001, tags: SIGNAL_TAGS, cross: true },
      { i: 6, id: 6002, tags: PED_TAGS },
      { i: 44, id: 6003, tags: STOP_TAGS },
    ]);
    upstream = (url, init) => (isOverpass(url.hostname) ? json(overpass) : base(url, init));
    const { status, body } = await postRoutes(request({ waypoints: [a, b] }));
    expect(status).toBe(200);
    expect(body.trafficSource).toBe('tomtom-live');
    const eco = body.candidates.find((c) => c.flavor === 'eco')!;
    expect(eco.dataSource).toBe('tomtom');
    expect(eco.trafficControls!.map((c) => c.kind)).toEqual(['signal', 'pedestrian-signal', 'stop-sign']);
    const [signal, ped, stop] = eco.trafficControls!;
    expect(signal.estimate).toMatchObject({ redChance: expect.any(Number), waitS: expect.any(Number), basis: expect.any(Array), sources: expect.arrayContaining(['osm']) });
    expect(ped.estimate).toMatchObject({ redChance: expect.any(Number), waitS: expect.any(Number), basis: expect.arrayContaining(['mid-block crosswalk']) });
    expect(stop.estimate).toBeUndefined();
    // Candidates with no lights near them simply carry none, and the key never leaks.
    for (const c of body.candidates) for (const t of c.trafficControls ?? []) if (t.kind === 'stop-sign') expect(t.estimate).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('test-secret-key');
  });

  it('estimates depend on departure time: a 01:00 departure is easier than a 17:30 one', async () => {
    /** Next instant (>= 1 day ahead, so always a future departure) at the given Palo Alto wall-clock time on a weekday. */
    const nextPacific = (hour: number, minute: number) => {
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
      const start = Math.ceil((Date.now() + 24 * 3600_000) / 60_000) * 60_000;
      for (let t = start; t < start + 14 * 24 * 3600_000; t += 60_000) {
        const parts = fmt.formatToParts(new Date(t));
        const get = (type: string) => parts.find((p) => p.type === type)!.value;
        if (Number(get('hour')) === hour && Number(get('minute')) === minute && !['Sat', 'Sun'].includes(get('weekday'))) return new Date(t).toISOString();
      }
      throw new Error('no matching departure time found');
    };
    const run = async (departAt: string) => {
      const a = uniq(PALO_ALTO);
      const b = uniq(SAN_MATEO);
      const pts = path(a, b, 60, 2500);
      const base = defaultUpstream();
      const overpass = overpassFor(pts, [{ i: 12, id: 7001, tags: SIGNAL_TAGS, cross: true }]);
      upstream = (url, init) => (isOverpass(url.hostname) ? json(overpass) : base(url, init));
      const { status, body } = await postRoutes(request({ waypoints: [a, b], departAt }));
      expect(status).toBe(200);
      return body.candidates.find((c) => c.id === 'osm-1')!.trafficControls![0].estimate!;
    };
    const night = await run(nextPacific(1, 0)); // weekday 01:00 local
    const peak = await run(nextPacific(17, 30)); // weekday 17:30 local
    expect(night.redChance).toBeLessThan(peak.redChance);
    expect(night.waitS).toBeLessThan(peak.waitS);
  });
});

describe('POST /api/routes: No turn on red', () => {
  useFreshServer();

  /** Arterial alternative with a signal at the vertex where OSRM makes its right turn (osm-1 turns right at pts[30]). */
  function rightTurnScene(opts: { sign?: boolean; signDirection?: number } = {}) {
    const a = uniq(PALO_ALTO);
    const b = uniq(SAN_MATEO);
    const pts = path(a, b, 60, 2500);
    const turnPt = pts[30];
    const base = defaultUpstream();
    const overpass = overpassFor(pts, [{ i: 30, id: 8001, tags: SIGNAL_TAGS, cross: true }]);
    const sign = destination(turnPt, 90, 8);
    const approachBrg = bearingDeg(pts[29], turnPt);
    // Unless a test says otherwise, the sign faces the approaching car (Mapillary aligned_direction = sign face).
    const signDirection = opts.signDirection ?? (approachBrg + 180) % 360;
    const features = opts.sign
      ? [
          {
            id: 'sign-1',
            object_value: 'regulatory--no-turn-on-red--g1',
            geometry: { type: 'Point', coordinates: [sign.lng, sign.lat] },
            aligned_direction: signDirection,
          },
        ]
      : [];
    upstream = (url, init) => {
      if (isOverpass(url.hostname)) return json(overpass);
      if (url.hostname === 'graph.mapillary.com') return json({ data: features });
      return base(url, init);
    };
    return { a, b, approachBrg };
  }

  const mapillaryCalls = () => calls.filter((c) => c.url.hostname === 'graph.mapillary.com');

  it('a Mapillary "No turn on red" sign sets turnOnRed prohibited with a mapillary source, and the token never leaks', async () => {
    process.env.MAPILLARY_TOKEN = MAPILLARY_SECRET;
    const { a, b } = rightTurnScene({ sign: true });
    const logs = spyOnConsole();
    try {
      const res = await realFetch(`${base}/api/routes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request({ waypoints: [a, b] })) });
      const raw = await res.text();
      expect(res.status).toBe(200);
      const body = JSON.parse(raw) as RouteResponse;
      const light = body.candidates.find((c) => c.id === 'osm-1')!.trafficControls!.find((t) => t.kind === 'signal')!;
      expect(light.turnOnRed).toBe('prohibited');
      expect(light.estimate!.sources).toEqual(expect.arrayContaining(['osm', 'mapillary']));
      expect(light.estimate!.basis).toContain('no turn on red');
      expect(light.estimate!.waitS).toBeGreaterThan(10); // full red wait, not the 6-10 s right-on-red wait

      // Token only ever travels in the Authorization header of the Mapillary request.
      const mly = mapillaryCalls();
      expect(mly.length).toBeGreaterThanOrEqual(1);
      for (const c of mly) {
        expect(c.url.href).not.toContain(MAPILLARY_SECRET);
        expect(decodeURIComponent(c.url.href)).not.toContain(MAPILLARY_SECRET);
        expect((c.init!.headers as Record<string, string>).Authorization).toBe(`OAuth ${MAPILLARY_SECRET}`);
        expect(c.url.searchParams.get('object_values')).toContain('regulatory--no-turn-on-red--g1');
      }
      for (const c of calls.filter((x) => x.url.hostname !== 'graph.mapillary.com')) {
        expect(c.url.href).not.toContain(MAPILLARY_SECRET);
        expect(JSON.stringify(c.init?.headers ?? {})).not.toContain(MAPILLARY_SECRET);
      }
      expect(raw).not.toContain(MAPILLARY_SECRET);
      expect(logs.text()).not.toContain(MAPILLARY_SECRET);
    } finally {
      logs.restore();
    }
  });

  it('a sign facing the car (aligned_direction opposite the approach) prohibits; a cross-street sign does not', async () => {
    process.env.MAPILLARY_TOKEN = MAPILLARY_SECRET;
    const lightOf = async (scene: { a: LatLng; b: LatLng }) => {
      const { status, body } = await postRoutes(request({ waypoints: [scene.a, scene.b] }));
      expect(status).toBe(200);
      return body.candidates.find((c) => c.id === 'osm-1')!.trafficControls!.find((t) => t.kind === 'signal')!;
    };
    const probe = rightTurnScene({ sign: false });
    const brg = probe.approachBrg; // the route's approach bearing at the light
    const norm = (d: number) => ((d % 360) + 360) % 360;

    // A sign facing the oncoming car (opposite the approach bearing) is the one that applies.
    resetTrafficControlsState({ paceMs: 0 });
    const facing = await lightOf(rightTurnScene({ sign: true, signDirection: norm(brg + 180) }));
    expect(facing.turnOnRed).toBe('prohibited');
    expect(facing.estimate!.sources).toEqual(expect.arrayContaining(['osm', 'mapillary']));

    // A sign facing the cross street (90 deg off) or the same way the car drives belongs to another approach.
    resetTrafficControlsState({ paceMs: 0 });
    // ... and decides nothing for this approach (undecided, not "allowed").
    const cross = await lightOf(rightTurnScene({ sign: true, signDirection: norm(brg + 90) }));
    expect(cross.turnOnRed).toBeUndefined();
    expect(cross.estimate!.sources).toEqual(['osm']);
    expect(cross.estimate!.waitS).toBeLessThanOrEqual(10);

    resetTrafficControlsState({ paceMs: 0 });
    const same = await lightOf(rightTurnScene({ sign: true, signDirection: norm(brg) }));
    expect(same.turnOnRed).toBeUndefined();
  });

  it('checked Mapillary with no sign: undecided (not "allowed"), no mapillary source, neutral label, short wait', async () => {
    process.env.MAPILLARY_TOKEN = MAPILLARY_SECRET;
    const { a, b } = rightTurnScene({ sign: false });
    const { status, body } = await postRoutes(request({ waypoints: [a, b] }));
    expect(status).toBe(200);
    const light = body.candidates.find((c) => c.id === 'osm-1')!.trafficControls!.find((t) => t.kind === 'signal')!;
    expect(light.turnOnRed).toBeUndefined();
    expect(light.estimate!.sources).toEqual(['osm']);
    expect(light.estimate!.basis).toContain('right turn (on red if allowed)');
    expect(light.estimate!.waitS).toBeGreaterThanOrEqual(6);
    expect(light.estimate!.waitS).toBeLessThanOrEqual(10);
    expect(mapillaryCalls().length).toBeGreaterThanOrEqual(1);
  });

  it('without a MAPILLARY_TOKEN there are zero Mapillary calls and turnOnRed stays unknown', async () => {
    const { a, b } = rightTurnScene({ sign: true });
    const { status, body } = await postRoutes(request({ waypoints: [a, b] }));
    expect(status).toBe(200);
    const light = body.candidates.find((c) => c.id === 'osm-1')!.trafficControls!.find((t) => t.kind === 'signal')!;
    expect(mapillaryCalls()).toHaveLength(0);
    expect(light.turnOnRed).toBeUndefined();
    expect(light.estimate!.sources).toEqual(['osm']);
    expect(light.estimate!.waitS).toBeGreaterThanOrEqual(6);
    expect(light.estimate!.waitS).toBeLessThanOrEqual(10);
  });

  it('a failing Mapillary (HTTP 500) never fails the route: estimates are still produced, token not leaked', async () => {
    process.env.MAPILLARY_TOKEN = MAPILLARY_SECRET;
    const { a, b } = rightTurnScene({ sign: true });
    const inner = upstream;
    upstream = (url, init) => (url.hostname === 'graph.mapillary.com' ? new Response('boom', { status: 500 }) : inner(url, init));
    const logs = spyOnConsole();
    try {
      const res = await realFetch(`${base}/api/routes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request({ waypoints: [a, b] })) });
      const raw = await res.text();
      expect(res.status).toBe(200);
      const body = JSON.parse(raw) as RouteResponse;
      const light = body.candidates.find((c) => c.id === 'osm-1')!.trafficControls!.find((t) => t.kind === 'signal')!;
      expect(mapillaryCalls().length).toBeGreaterThanOrEqual(1);
      expect(light.turnOnRed).toBeUndefined();
      expect(light.estimate).toMatchObject({ sources: ['osm'] });
      expect(controlsWarned(body.warnings)).toBe(false);
      expect(raw).not.toContain(MAPILLARY_SECRET);
      expect(logs.text()).not.toContain(MAPILLARY_SECRET);
    } finally {
      logs.restore();
    }
  });

  it('a Manhattan route prohibits turn-on-red by the NYC rule, with a city-rule source and no Mapillary call', async () => {
    process.env.MAPILLARY_TOKEN = MAPILLARY_SECRET; // even with a token, NYC needs no lookup
    const a = uniq(TIMES_SQUARE);
    const b = uniq(CENTRAL_PARK);
    const straight = path(a, b, 60, 0); // OSRM candidate 0: straight along the line
    const arterial = path(a, b, 60, 2500); // candidate 1
    const base = defaultUpstream();
    const overpass = {
      elements: [
        ...overpassFor(straight, [{ i: 10, id: 9001, tags: SIGNAL_TAGS, cross: true }]).elements,
        ...overpassFor(arterial, [
          { i: 12, id: 9002, tags: SIGNAL_TAGS, cross: true },
          { i: 30, id: 9003, tags: SIGNAL_TAGS, cross: true }, // osm-1 turns right here
        ]).elements,
      ],
    };
    upstream = (url, init) => (isOverpass(url.hostname) ? json(overpass) : base(url, init));
    const { status, body } = await postRoutes(request({ waypoints: [a, b] }));
    expect(status).toBe(200);
    const lights = body.candidates.flatMap((c) => c.trafficControls ?? []).filter((t) => t.kind === 'signal');
    expect(lights.length).toBeGreaterThanOrEqual(1);
    for (const light of lights) {
      expect(light.turnOnRed).toBe('prohibited');
      // The "NYC rule" source belongs to right turns only; straight-through lights show just OSM.
      const right = light.estimate!.basis.includes('no turn on red');
      expect(light.estimate!.sources!.includes('city-rule')).toBe(right);
      expect(light.estimate!.sources).not.toContain('mapillary');
    }
    expect(lights.some((l) => l.estimate!.sources!.includes('city-rule'))).toBe(true);
    expect(lights.some((l) => !l.estimate!.sources!.includes('city-rule'))).toBe(true);
    expect(mapillaryCalls()).toHaveLength(0);
  });

  it('a Jersey City route (outside NYC) is not covered by the city rule', async () => {
    const a = uniq({ lat: 40.7178, lng: -74.0431 }); // Jersey City, NJ
    const b = uniq({ lat: 40.7282, lng: -74.0776 });
    const pts = path(a, b, 60, 2500);
    const base = defaultUpstream();
    const overpass = overpassFor(pts, [{ i: 12, id: 9101, tags: SIGNAL_TAGS, cross: true }]);
    upstream = (url, init) => (isOverpass(url.hostname) ? json(overpass) : base(url, init));
    const { status, body } = await postRoutes(request({ waypoints: [a, b] }));
    expect(status).toBe(200);
    const lights = body.candidates.flatMap((c) => c.trafficControls ?? []).filter((t) => t.kind === 'signal');
    expect(lights.length).toBeGreaterThanOrEqual(1);
    for (const light of lights) {
      expect(light.turnOnRed).toBeUndefined();
      expect(light.estimate!.sources).not.toContain('city-rule');
    }
  });
});

describe('geocoding', () => {
  it('returns US-only Photon results without a key', async () => {
    const res = await realFetch(`${base}/api/geocode/search?q=toronto`);
    const body = (await res.json()) as Array<{ label: string; lat: number }>;
    expect(res.status).toBe(200);
    expect(body).toHaveLength(1);
    expect(body[0].label).toBe('Toronto, OH');
  });

  it('accepts typed coordinates (US only)', async () => {
    const us = await (await realFetch(`${base}/api/geocode/search?q=${encodeURIComponent('37.44, -122.14')}`)).json();
    expect(us).toEqual([expect.objectContaining({ kind: 'Coordinates', lat: 37.44, lng: -122.14 })]);
    const ca = await (await realFetch(`${base}/api/geocode/search?q=${encodeURIComponent('43.65,-79.38')}`)).json();
    expect(ca).toEqual([]);
  });

  it('reports 502 when every geocoder is down', async () => {
    upstream = () => new Response('', { status: 500 });
    const res = await realFetch(`${base}/api/geocode/search?q=nowhere%20special`);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: 'UPSTREAM_FAILED' });
  });

  it('reverse geocodes with inUnitedStates from the boundary, and degrades to a dropped pin', async () => {
    const ok = await (await realFetch(`${base}/api/geocode/reverse?lat=37.4419&lng=-122.143`)).json();
    expect(ok).toMatchObject({ label: 'Middlefield Road, Palo Alto, CA 94301', countryCode: 'US', inUnitedStates: true });
    upstream = () => new Response('', { status: 500 });
    const windsor = await (await realFetch(`${base}/api/geocode/reverse?lat=42.3&lng=-83.03`)).json();
    expect(windsor).toMatchObject({ inUnitedStates: false, label: expect.stringMatching(/^Dropped pin/) });
    const bad = await realFetch(`${base}/api/geocode/reverse?lat=abc&lng=1`);
    expect(bad.status).toBe(400);
  });
});

describe('tiles', () => {
  it('404s without a key and validates addresses', async () => {
    expect((await realFetch(`${base}/api/tiles/basemap/3/1/2.png`)).status).toBe(404);
    process.env.TOMTOM_API_KEY = 'test-secret-key';
    expect((await realFetch(`${base}/api/tiles/basemap/3/8/2.png`)).status).toBe(400);
    expect((await realFetch(`${base}/api/tiles/satellite/3/1/2.png`)).status).toBe(400);
    expect((await realFetch(`${base}/api/tiles/basemap/23/1/2.png`)).status).toBe(400);
  });

  it('proxies without sharing TomTom tiles between users, and never leaks the key', async () => {
    process.env.TOMTOM_API_KEY = 'test-secret-key';
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    upstream = () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } });
    const first = await realFetch(`${base}/api/tiles/traffic-flow/12/655/1583.png?theme=dark`);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('image/png');
    // Only the viewer's own browser may keep it (TomTom terms §11.4): no server cache, no shared edge cache.
    expect(first.headers.get('cache-control')).toBe('private, max-age=60');
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(png);
    expect(calls[0].url.pathname).toBe('/traffic/map/4/tile/flow/relative0-dark/12/655/1583.png');
    await realFetch(`${base}/api/tiles/traffic-flow/12/655/1583.png?theme=dark`);
    expect(calls).toHaveLength(2);
    const basemap = await realFetch(`${base}/api/tiles/basemap/5/5/12.png`);
    expect(basemap.headers.get('cache-control')).toBe('private, max-age=86400');
    const body = await basemap.text();
    expect(body).not.toContain('test-secret-key');
  });

  it('serves terrain without a key, cacheable for good, and only at the zooms the map uses', async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    upstream = () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } });
    const res = await realFetch(`${base}/api/tiles/terrain/12/655/1583.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    expect(calls[0].url.href).toBe('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/12/655/1583.png');
    expect((await realFetch(`${base}/api/tiles/terrain/13/655/1583.png`)).status).toBe(400);
    upstream = () => new Response('missing', { status: 404 });
    const missing = await realFetch(`${base}/api/tiles/terrain/12/655/1584.png`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control') ?? '').not.toContain('immutable');
  });

  it('stops fetching a terrain tile the map no longer wants', async () => {
    let upstreamSignal: AbortSignal | undefined;
    upstream = (_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) =>
        upstreamSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }),
      );
    };
    const viewer = new AbortController();
    const gone = realFetch(`${base}/api/tiles/terrain/12/655/1583.png`, { signal: viewer.signal }).catch(() => 'gone');
    await vi.waitFor(() => expect(upstreamSignal).toBeDefined());
    viewer.abort();
    expect(await gone).toBe('gone');
    await vi.waitFor(() => expect(upstreamSignal!.aborted).toBe(true));
  });
});

// ---------------------------------------------------------------------------
// POST /api/export-stops
// ---------------------------------------------------------------------------

describe('POST /api/export-stops', () => {
  const post = async (body: unknown) => {
    const res = await realFetch(`${base}/api/export-stops`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, any> };
  };
  const exportBody = (turnsM: number[] = [4000, 9000]) => ({ points: path(PALO_ALTO, SAN_MATEO, 40), turnsM });

  it('rejects an invalid body with 400 BAD_REQUEST', async () => {
    for (const bad of [{}, { points: [PALO_ALTO], turnsM: [] }, { points: path(PALO_ALTO, SAN_MATEO, 5) }, { points: [PALO_ALTO, { lat: 99, lng: 0 }], turnsM: [] }]) {
      const r = await post(bad);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('BAD_REQUEST');
      expect(typeof r.body.error).toBe('string');
    }
  });

  it('rejects a route that starts outside the US with 400 OUTSIDE_US', async () => {
    const r = await post({ points: [{ lat: 43.65, lng: -79.38 }, { lat: 43.7, lng: -79.4 }], turnsM: [] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('OUTSIDE_US');
  });

  it('returns checked stops (origin, destination, at most 9 stops) with no-store caching', async () => {
    const b = exportBody();
    const r = await post(b);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.body.origin).toEqual(b.points[0]);
    expect(r.body.destination).toEqual(b.points.at(-1));
    expect(Array.isArray(r.body.waypoints)).toBe(true);
    expect(r.body.waypoints.length).toBeLessThanOrEqual(9);
    expect(typeof r.body.verified).toBe('boolean');
    expect(typeof r.body.offRouteM).toBe('number');
    expect(typeof r.body.checks).toBe('number');
  });

  it('still answers 200 with verified:false when OSRM is down', async () => {
    upstream = () => new Response('down', { status: 503 });
    const b = exportBody();
    const r = await post(b);
    expect(r.status).toBe(200);
    expect(r.body.verified).toBe(false);
    expect(r.body.origin).toEqual(b.points[0]);
    expect(r.body.destination).toEqual(b.points.at(-1));
    expect(r.body.waypoints.length).toBeLessThanOrEqual(9);
  });
});

// ---------------------------------------------------------------------------
// Two-phase enrichment, compact wire format, and single-flavor upgrade
// ---------------------------------------------------------------------------

describe('route acquisition speedups (2-phase enrich, compact wire, single-flavor)', () => {
  it('supports POST /api/routes?enrich=none + compact wire + POST /api/routes/enrich', async () => {
    const { expandRouteResponse } = await import('../../src/shared/compactRoute');
    const phase1Res = await realFetch(`${base}/api/routes?enrich=none&compact=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Compact-Points': '1' },
      body: JSON.stringify({ waypoints: [PALO_ALTO, SAN_MATEO], style: DEFAULT_STYLE, vehicle: CIVIC_2020 }),
    });
    expect(phase1Res.status).toBe(200);
    const wire1 = (await phase1Res.json()) as { candidates: Array<{ points?: unknown; compactPoints?: { p6: string } }> };
    expect(wire1.candidates.length).toBeGreaterThan(0);
    expect(wire1.candidates[0].points).toBeUndefined();
    expect(wire1.candidates[0].compactPoints?.p6).toBeTruthy();
    const expanded1 = expandRouteResponse(wire1 as any);
    expect(expanded1.candidates[0].points.length).toBeGreaterThan(2);
    expect(expanded1.candidates[0].points[0].elevationM).toBeUndefined();
    expect(expanded1.candidates[0].trafficControls).toBeUndefined();

    // Phase 2 enriches elevation and controls on the compact candidates.
    const phase2Res = await realFetch(`${base}/api/routes/enrich?compact=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Compact-Points': '1' },
      body: JSON.stringify({ candidates: wire1.candidates }),
    });
    expect(phase2Res.status).toBe(200);
    const wire2 = (await phase2Res.json()) as { candidates: Array<{ points?: unknown; compactPoints?: { p6: string; e10?: string } }> };
    expect(wire2.candidates[0].compactPoints?.e10).toBeTruthy();
    const expanded2 = expandRouteResponse(wire2 as any);
    expect(expanded2.candidates[0].points[0].elevationM).toBeDefined();
  });

  describe('POST /api/routes/enrich input validation', () => {
    const goodPoints = [
      { lat: 37.44, lng: -122.14, distanceM: 0 },
      { lat: 37.45, lng: -122.15, distanceM: 1500 },
    ];
    const goodCandidate = (over: Record<string, unknown> = {}) => ({
      id: 'c1',
      flavor: 'fastest',
      label: 'Test',
      points: goodPoints,
      lengthM: 1500,
      travelTimeS: 200,
      noTrafficTravelTimeS: 200,
      trafficDelayS: 0,
      departureTime: '2026-01-01T00:00:00Z',
      arrivalTime: '2026-01-01T00:03:20Z',
      traffic: [],
      speedLimits: [],
      maneuvers: [],
      roadSections: [],
      dataSource: 'simulated',
      ...over,
    });
    const enrich = async (candidate: unknown) => {
      const res = await realFetch(`${base}/api/routes/enrich`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ candidates: [candidate], skipElevation: true }),
      });
      return { status: res.status, body: (await res.json()) as { code?: string } };
    };

    it('accepts a well-formed candidate', async () => {
      expect((await enrich(goodCandidate())).status).toBe(200);
    });

    it.each([
      ['numeric compactPoints.p6', { points: undefined, compactPoints: { p6: 5 } }],
      ['non-string compactPoints.e10', { points: undefined, compactPoints: { p6: '_p~iF~ps|U', e10: 7 } }],
      ['missing id', { id: undefined }],
      ['empty id', { id: '' }],
      ['non-finite-on-the-wire lengthM (null)', { lengthM: null }],
      ['negative travelTimeS', { travelTimeS: -1 }],
      ['string lengthM', { lengthM: '1500' }],
      ['non-array roadSections', { roadSections: 'x' }],
      ['non-array maneuvers', { maneuvers: {} }],
      ['null point coordinate', { points: [{ lat: null, lng: -122.14, distanceM: 0 }, goodPoints[1]] }],
      ['missing distanceM', { points: [{ lat: 37.44, lng: -122.14 }, goodPoints[1]] }],
      [
        'more than 250,000 points (compact wire)',
        // polyline6: the first point, then 250,000 zero deltas ('?' encodes 0 for lat and for lng).
        { points: undefined, compactPoints: { p6: `_p~iF~ps|U${'??'.repeat(250_000)}` } },
      ],
    ])('rejects %s with 400 BAD_REQUEST', async (_name, over) => {
      const r = await enrich(goodCandidate(over));
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('BAD_REQUEST');
    });

    it('accepts a long provider route (more points than an imported GPX path may have)', async () => {
      const points = Array.from({ length: 20_001 }, (_, i) => ({ lat: 37.44 + i * 1e-5, lng: -122.14, distanceM: i * 1.11 }));
      expect((await enrich(goodCandidate({ points, lengthM: 20_000 * 1.11 }))).status).toBe(200);
    });
  });

  it('fetches only the requested flavor subset when flavors:["thrilling"] is passed with TomTom', async () => {
    process.env.TOMTOM_API_KEY = 'test-key';
    const seenTypes: string[] = [];
    upstream = (url) => {
      if (url.hostname === 'api.tomtom.com' && url.pathname.startsWith('/routing/')) {
        const routeType = url.searchParams.get('routeType') ?? '';
        const locs = decodeURIComponent(url.pathname.split('/calculateRoute/')[1].split('/json')[0]);
        seenTypes.push(routeType);
        return json(tomtomResponse(locs, routeType, 0, false));
      }
      if (url.hostname.includes('open-meteo')) return json({ elevation: Array(200).fill(50) });
      return json({ elements: [] });
    };
    const res = await realFetch(`${base}/api/routes?enrich=none`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        waypoints: [PALO_ALTO, SAN_MATEO],
        style: { ...DEFAULT_STYLE, exhilaration: 85, levelId: 'spirited' },
        vehicle: CIVIC_2020,
        flavors: ['thrilling'],
      }),
    });
    expect(res.status).toBe(200);
    expect(seenTypes).toEqual(['thrilling']);
  });
});
