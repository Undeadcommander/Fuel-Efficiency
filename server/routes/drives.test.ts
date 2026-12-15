/** POST /api/drives/discover: validation, error shapes, and the real pipeline with OSRM + elevation mocked at fetch. */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { DRIVE_RADIUS_LIMITS_M } from '../../src/shared/api';
import { SAMPLE_DRIVE_CENTER } from '../../src/shared/fixtures/drives';
import { CIVIC_2020 } from '../../src/shared/fixtures/vehicles';
import { destination, haversineM } from '../../src/shared/geo';
import type { DriveDiscoveryResponse, LatLng } from '../../src/shared/types';
import { resetDriveDiscoveryState } from '../lib/driveDiscovery';
import { resetElevationState } from '../lib/elevation';
import { validateConditionsRequest, validateDriveRequest } from './drives';
import { isInUnitedStates } from '../../src/shared/usBoundary';

const realFetch = globalThis.fetch;
let server: Server;
let base = '';
type Upstream = (url: URL) => Promise<Response> | Response;
let upstream: Upstream;
const calls: URL[] = [];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Google polyline (precision 6), as OSRM's polyline6 geometry. */
function encodePolyline6(points: LatLng[]): string {
  let out = '';
  let pLat = 0;
  let pLng = 0;
  const enc = (v: number) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (x >= 0x20) {
      s += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
      x >>= 5;
    }
    return s + String.fromCharCode(x + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * 1e6);
    const lng = Math.round(p.lng * 1e6);
    out += enc(lat - pLat) + enc(lng - pLng);
    pLat = lat;
    pLng = lng;
  }
  return out;
}

/** A wiggly road through the skeleton's points (so the loop has corners), as an OSRM route response. */
function osrmLoop(skeleton: LatLng[]): Response {
  const pts: LatLng[] = [];
  for (let i = 1; i < skeleton.length; i++) {
    const a = skeleton[i - 1];
    const b = skeleton[i];
    const n = Math.max(2, Math.round(haversineM(a, b) / 40));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      const p = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
      pts.push(destination(p, 90, 60 * Math.sin(k / 3)));
    }
  }
  pts.push(skeleton[skeleton.length - 1]);
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += haversineM(pts[i - 1], pts[i]);
  const segs = pts.slice(1).map((p, i) => haversineM(pts[i], p));
  return json({
    code: 'Ok',
    routes: [
      {
        distance: length,
        duration: length / 18,
        geometry: encodePolyline6(pts),
        legs: [
          {
            distance: length,
            duration: length / 18,
            summary: 'Loop Rd',
            steps: [
              { distance: length, duration: length / 18, name: 'Loop Rd', ref: '', maneuver: { type: 'depart', modifier: '', location: [pts[0].lng, pts[0].lat] }, geometry: '' },
              { distance: 0, duration: 0, name: 'Loop Rd', ref: '', maneuver: { type: 'arrive', modifier: '', location: [pts[0].lng, pts[0].lat] }, geometry: '' },
            ],
            annotation: { distance: segs, duration: segs.map((d) => d / 18), speed: segs.map(() => 18) },
          },
        ],
      },
    ],
  });
}

function decodeCoords(url: URL): LatLng[] {
  const path = decodeURIComponent(url.pathname.split('/').pop() ?? '');
  return path.split(';').map((s) => {
    const [lng, lat] = s.split(',').map(Number);
    return { lat, lng };
  });
}

const defaultUpstream: Upstream = (url) => {
  if (url.pathname.includes('/route/v1/driving/')) return osrmLoop(decodeCoords(url));
  if (url.hostname.includes('open-meteo')) {
    const n = (url.searchParams.get('latitude') ?? '').split(',').length;
    return json({ elevation: Array.from({ length: n }, (_, i) => 100 + 40 * Math.sin(i / 4)) });
  }
  return json({ error: 'unexpected upstream' }, 500);
};

beforeAll(async () => {
  process.env.TRUST_CF_CONNECTING_IP = '1';
  server = createApp().listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === base) return realFetch(input, init);
    calls.push(url);
    return upstream(url);
  });
});

afterAll(() => {
  delete process.env.TRUST_CF_CONNECTING_IP;
  vi.restoreAllMocks();
  server.close();
});

beforeEach(() => {
  delete process.env.TOMTOM_API_KEY;
  calls.length = 0;
  upstream = defaultUpstream;
  resetDriveDiscoveryState({ osrmIntervalMs: 0 });
  resetElevationState();
});

// Drive searches are rate limited per client (6/min): each request poses as its own client, as behind Cloudflare.
let clientN = 0;
const post = (body: unknown) =>
  realFetch(`${base}/api/drives/discover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': `10.1.0.${++clientN}` },
    body: JSON.stringify(body),
  });

const AREA = { ...SAMPLE_DRIVE_CENTER, radiusM: 16_000, label: 'Los Gatos, CA' };

describe('validateDriveRequest', () => {
  it('rejects a missing or broken area', () => {
    expect(validateDriveRequest(undefined)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(validateDriveRequest({})).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(validateDriveRequest({ area: { lat: 'x', lng: 1, radiusM: 10_000 } })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(validateDriveRequest({ area: { lat: 37, lng: -122 } })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(validateDriveRequest({ area: { lat: 37, lng: -122, radiusM: -5 } })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });

  it('rejects areas outside the US', () => {
    const v = validateDriveRequest({ area: { lat: 43.6532, lng: -79.3832, radiusM: 20_000 } });
    expect(v).toMatchObject({ ok: false, status: 400, code: 'OUTSIDE_US' });
  });

  it('parses avoidPopulated as a strict boolean that defaults to false', () => {
    const v = (extra: object) => validateDriveRequest({ area: AREA, ...extra });
    const get = (r: ReturnType<typeof validateDriveRequest>) => r.ok && r.value.avoidPopulated;
    expect(get(v({}))).toBe(false);
    expect(get(v({ avoidPopulated: true }))).toBe(true);
    expect(get(v({ avoidPopulated: false }))).toBe(false);
    expect(get(v({ avoidPopulated: 'yes' }))).toBe(false);
    expect(get(v({ avoidPopulated: 1 }))).toBe(false);
  });

  it('parses startAtCenter as a strict boolean that defaults to false', () => {
    const v = (extra: object) => validateDriveRequest({ area: AREA, ...extra });
    const get = (r: ReturnType<typeof validateDriveRequest>) => r.ok && r.value.startAtCenter;
    expect(get(v({}))).toBe(false);
    expect(get(v({ startAtCenter: true }))).toBe(true);
    expect(get(v({ startAtCenter: false }))).toBe(false);
    expect(get(v({ startAtCenter: 'yes' }))).toBe(false);
    expect(get(v({ startAtCenter: 1 }))).toBe(false);
  });

  it('keeps valid road-tile seeds inside the area and drops malformed, out-of-area or excess seeds', () => {
    const okSeed = {
      name: 'Hicks Rd',
      points: [
        { lat: AREA.lat + 0.02, lng: AREA.lng + 0.02 },
        { lat: AREA.lat + 0.04, lng: AREA.lng + 0.04 },
      ],
    };
    const farSeed = {
      name: 'Too Far',
      points: [
        { lat: AREA.lat + 2, lng: AREA.lng },
        { lat: AREA.lat + 2.1, lng: AREA.lng },
      ],
    };
    const badSeed = { points: [{ lat: AREA.lat, lng: AREA.lng }] };
    const v = validateDriveRequest({
      area: AREA,
      seeds: [okSeed, farSeed, badSeed, okSeed, okSeed, okSeed, okSeed],
    });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value.seeds).toHaveLength(4);
      expect(v.value.seeds?.[0]).toEqual(okSeed);
    }
  });

  it('clamps the radius, trims the label, defaults the style and avoids unpaved roads by default', () => {
    const tiny = validateDriveRequest({ area: { ...AREA, radiusM: 10, label: `  ${'x'.repeat(500)}  ` } });
    expect(tiny.ok && tiny.value.area.radiusM).toBe(DRIVE_RADIUS_LIMITS_M.min);
    expect(tiny.ok && tiny.value.area.label?.length).toBe(120);
    expect(tiny.ok && tiny.value.avoidUnpaved).toBe(true);
    expect(tiny.ok && tiny.value.style.exhilaration).toBeGreaterThanOrEqual(0);
    const huge = validateDriveRequest({ area: { ...AREA, radiusM: 1e9 }, avoidUnpaved: false, style: { exhilaration: 300, preferences: {} } });
    expect(huge.ok && huge.value.area.radiusM).toBe(DRIVE_RADIUS_LIMITS_M.max);
    expect(huge.ok && huge.value.avoidUnpaved).toBe(false);
    expect(huge.ok && huge.value.style.exhilaration).toBe(100);
  });

  it('accepts a drawn box, resizes it to the limits and starts loops inside the US', () => {
    const tiny = { south: 37.2, west: -122.0, north: 37.21, east: -121.99 };
    const ok = validateDriveRequest({ area: { lat: 37.205, lng: -121.995, radiusM: 1, bounds: tiny } });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.value.area.radiusM).toBe(DRIVE_RADIUS_LIMITS_M.min);
    expect(ok.value.area.bounds!.north - ok.value.area.bounds!.south).toBeGreaterThan(0.01);
    // A box over the coast whose center is at sea starts on land.
    const coast = { south: 36.5, west: -122.6, north: 36.8, east: -121.7 };
    const c = validateDriveRequest({ area: { lat: 36.65, lng: -122.15, radiusM: 1, bounds: coast } });
    expect(c.ok).toBe(true);
    if (c.ok) expect(isInUnitedStates(c.value.area)).toBe(true);
  });

  it('rejects broken or foreign drawn boxes', () => {
    const broken = validateDriveRequest({ area: { lat: 37.2, lng: -122, radiusM: 1, bounds: { south: 38, west: -122, north: 37, east: -121 } } });
    expect(broken.ok).toBe(false);
    const paris = validateDriveRequest({ area: { lat: 48.85, lng: 2.35, radiusM: 1, bounds: { south: 48.8, west: 2.3, north: 48.9, east: 2.4 } } });
    expect(paris.ok).toBe(false);
    if (!paris.ok) expect(paris.code).toBe('OUTSIDE_US');
  });

  it('checks the vehicle when one is sent', () => {
    expect(validateDriveRequest({ area: AREA, vehicle: { ...CIVIC_2020, massKg: -1 } })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    const ok = validateDriveRequest({ area: AREA, vehicle: CIVIC_2020 });
    expect(ok.ok && ok.value.vehicle?.id).toBe(CIVIC_2020.id);
  });
});

describe('POST /api/drives/discover', () => {
  it('answers bad requests with ApiError JSON', async () => {
    const res = await post({ area: { lat: 43.6532, lng: -79.3832, radiusM: 20_000 } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'OUTSIDE_US' });
    expect(calls).toHaveLength(0);
  });

  it('finds, describes and ranks loops from OpenStreetMap routing without a TomTom key', async () => {
    const res = await post({ area: AREA, vehicle: CIVIC_2020 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DriveDiscoveryResponse;
    expect(body.dataSource).toBe('osm');
    expect(body.area).toMatchObject({ lat: AREA.lat, lng: AREA.lng, radiusM: AREA.radiusM, label: 'Los Gatos, CA' });
    expect(body.drives.length).toBeGreaterThan(0);
    for (const d of body.drives) {
      expect(d.route.points.length).toBeGreaterThan(10);
      expect(d.character.cornersPerKm).toBeGreaterThan(0);
      expect(d.character.elevationKnown).toBe(true);
      expect(d.name).toMatch(/loop|out-and-back/);
    }
    expect(body.warnings.join(' ')).toMatch(/OpenStreetMap/);
    expect(calls.some((u) => u.pathname.includes('/route/v1/driving/'))).toBe(true);
    // The drives arrive with their traffic conditions: here the time-of-day model (no key), nothing left to check.
    expect(body.conditions).toMatchObject({ trafficSource: 'simulated', incidents: [] });
    expect(Object.keys(body.conditions!.busyness)).toEqual(body.drives.map((d) => d.id));
    expect(body.conditions!.pendingLive).toBeUndefined();
  });

  it('serves a repeat OpenStreetMap search from cache, separated by startAtCenter', async () => {
    await post({ area: AREA });
    const first = calls.length;
    const res = await post({ area: AREA });
    expect(res.status).toBe(200);
    expect(calls.length).toBe(first);
    const anchored = await post({ area: AREA, startAtCenter: true });
    expect(anchored.status).toBe(200);
    expect(calls.length).toBeGreaterThan(first);
  });

  it('accepts ?priority=background for non-blocking preference prefetch', async () => {
    const res = await realFetch(`${base}/api/drives/discover?compact=1&priority=background`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': `10.1.0.${++clientN}` },
      body: JSON.stringify({ area: AREA, avoidPopulated: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DriveDiscoveryResponse;
    expect(body.drives.length).toBeGreaterThan(0);
  });

  it('limits searches per client', async () => {
    upstream = () => json({ message: 'down' }, 503);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await realFetch(`${base}/api/drives/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '10.2.0.1' },
        body: JSON.stringify({ area: { lat: 43.6532, lng: -79.3832, radiusM: 20_000 } }),
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 8).every((s) => s === 400)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it('answers 502 UPSTREAM_FAILED when routing is down', async () => {
    upstream = () => json({ message: 'down' }, 503);
    const res = await post({ area: AREA });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: 'UPSTREAM_FAILED' });
  });
});

describe('POST /api/drives/conditions', () => {
  const path = (from: LatLng = SAMPLE_DRIVE_CENTER) => [from, destination(from, 90, 2000), destination(from, 135, 2500), from];
  const drive = (id: string, extra: Record<string, unknown> = {}) => ({ id, path: path(), lengthM: 6000, travelTimeS: 600, motorwayShare: 0, urbanShare: 0.2, ...extra });
  const postConditions = (body: unknown, ip = `10.3.0.${++clientN}`) =>
    realFetch(`${base}/api/drives/conditions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify(body),
    });

  it('validates the drives', () => {
    expect(validateConditionsRequest(null)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(validateConditionsRequest({ drives: [] })).toMatchObject({ ok: false });
    expect(validateConditionsRequest({ drives: [drive('a'), drive('a')] })).toMatchObject({ ok: false });
    expect(validateConditionsRequest({ drives: [drive('a', { path: [SAMPLE_DRIVE_CENTER] })] })).toMatchObject({ ok: false });
    expect(validateConditionsRequest({ drives: [drive('a', { path: [{ lat: 'x', lng: 1 }, SAMPLE_DRIVE_CENTER] })] })).toMatchObject({ ok: false });
    expect(validateConditionsRequest({ drives: Array.from({ length: 9 }, (_, i) => drive(`d${i}`)) })).toMatchObject({ ok: false });
    expect(validateConditionsRequest({ drives: [drive('a', { path: path({ lat: 43.65, lng: -79.38 }) })] })).toMatchObject({ ok: false, code: 'OUTSIDE_US' });
    // A US loop that grazes the border is fine (only the start must be in the US).
    const grazing = [SAMPLE_DRIVE_CENTER, { lat: 43.65, lng: -79.38 }, SAMPLE_DRIVE_CENTER];
    expect(validateConditionsRequest({ drives: [drive('a', { path: grazing })] })).toMatchObject({ ok: true });
    const ok = validateConditionsRequest({ drives: [drive('a', { motorwayShare: 7, urbanShare: -1, lengthM: 'x' })] });
    expect(ok).toMatchObject({ ok: true, liveOnly: false, value: [{ id: 'a', motorwayShare: 1, urbanShare: 0, lengthM: 0 }] });
    expect(validateConditionsRequest({ drives: [drive('a')], liveOnly: true })).toMatchObject({ ok: true, liveOnly: true });
    expect(validateConditionsRequest({ drives: [drive('a')], liveOnly: 'yes' })).toMatchObject({ ok: true, liveOnly: false });
  });

  it('answers 200 with modeled traffic and no upstream calls without a TomTom key', async () => {
    const res = await postConditions({ drives: [drive('a'), drive('b')] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { trafficSource: string; busyness: Record<string, number[]>; warnings: string[] };
    expect(body.trafficSource).toBe('simulated');
    expect(Object.keys(body.busyness)).toEqual(['a', 'b']);
    expect(calls).toHaveLength(0);
  });

  it('answers 400 with the ApiError shape for a bad body', async () => {
    const res = await postConditions({ drives: 'nope' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'BAD_REQUEST', error: expect.any(String) });
  });

  it('has its own rate-limit bucket, separate from discovery', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await postConditions({ drives: [drive('a')] }, '10.4.0.1')).status);
    expect(statuses.slice(0, 4).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    // The same client can still search for drives.
    const res = await realFetch(`${base}/api/drives/discover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '10.4.0.1' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});
