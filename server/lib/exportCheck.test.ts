import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_EXPORT_POINTS } from '../../src/shared/api';
import type { LatLng } from '../../src/shared/types';
import { exportRouteFromBody, osrmStopsRouter } from './exportCheck';
import { resetBreakers } from './routingShared';

const A: LatLng = { lat: 37.4419, lng: -122.143 };
const B: LatLng = { lat: 37.5507, lng: -122.3138 };
const line = (n: number): LatLng[] => Array.from({ length: n }, (_, i) => ({ lat: A.lat + ((B.lat - A.lat) * i) / (n - 1), lng: A.lng + ((B.lng - A.lng) * i) / (n - 1) }));

describe('exportRouteFromBody', () => {
  it('builds a route with recomputed distances and clamped turn maneuvers', () => {
    const pts = line(10).map((p) => ({ ...p, distanceM: 1 })); // client distances are ignored
    const out = exportRouteFromBody({ points: pts, turnsM: [-50, 5000, 1e9] });
    if (!('route' in out)) throw new Error(out.error);
    const { route } = out;
    expect(route.points).toHaveLength(10);
    expect(route.points[0].distanceM).toBe(0);
    expect(route.lengthM).toBeGreaterThan(10_000);
    expect(route.lengthM).toBe(route.points.at(-1)!.distanceM);
    expect(route.maneuvers.map((m) => m.distanceM)).toEqual([0, 5000, route.lengthM]);
    expect(route.maneuvers.every((m) => m.type === 'turn-right' && m.instruction === '' && !m.likelyStop)).toBe(true);
  });

  it('rejects malformed bodies', () => {
    const ok = { points: line(5), turnsM: [] };
    const cases: unknown[] = [
      undefined,
      null,
      'x',
      {},
      { ...ok, points: [A] },
      { ...ok, points: 'nope' },
      { ...ok, turnsM: undefined },
      { ...ok, turnsM: 'x' },
      { ...ok, turnsM: [1, Infinity] },
      { ...ok, turnsM: [1, null] },
      { ...ok, turnsM: Array.from({ length: 5001 }, () => 1) },
      { ...ok, points: [A, { lat: 91, lng: 0 }] },
      { ...ok, points: [A, { lat: 0, lng: -181 }] },
      { ...ok, points: [A, { lat: NaN, lng: 0 }] },
      { ...ok, points: [A, { lat: '37', lng: '-122' }] },
      { ...ok, points: [A, null] },
      { ...ok, points: [A, { ...A }] }, // zero length
      { ...ok, points: Array.from({ length: MAX_EXPORT_POINTS + 1 }, (_, i) => ({ lat: 37 + i * 1e-6, lng: -122 })) },
    ];
    for (const c of cases) expect(exportRouteFromBody(c), JSON.stringify(c)?.slice(0, 80)).toHaveProperty('error');
  });

  it('accepts exactly MAX_EXPORT_POINTS points', () => {
    const pts = Array.from({ length: MAX_EXPORT_POINTS }, (_, i) => ({ lat: 37 + i * 1e-5, lng: -122 }));
    expect(exportRouteFromBody({ points: pts, turnsM: [] })).toHaveProperty('route');
  });
});

describe('osrmStopsRouter', () => {
  let urls: URL[];
  beforeEach(() => {
    resetBreakers();
    urls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        urls.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url));
        // polyline6: "_ibE_ibE" is a 0.1 deg step in lat and lng, so two steps give (0.1,0.1) then (0.2,0.2)
        return new Response(JSON.stringify({ code: 'Ok', routes: [{ distance: 1, duration: 1, geometry: '_ibE_ibE_ibE_ibE', legs: [] }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('routes through the stops with continue_straight=false and returns lat/lng', async () => {
    const path = await osrmStopsRouter([A, line(3)[1], B]);
    expect(urls).toHaveLength(1);
    expect(urls[0].searchParams.get('continue_straight')).toBe('false');
    expect(urls[0].pathname.split('/driving/')[1].split(';')).toHaveLength(3);
    expect(path).toHaveLength(2);
    expect(path[0].lat).toBeCloseTo(0.1, 6);
    expect(path[0].lng).toBeCloseTo(0.1, 6);
    expect(path[1].lat).toBeCloseTo(0.2, 6);
    expect(path[1].lng).toBeCloseTo(0.2, 6);
  });
});
