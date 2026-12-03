import { describe, expect, it } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../shared/fixtures/routes';
import { haversineM } from '../../shared/geo';
import { boundsOf, isFiniteLatLng, sliceRoute, thinForDisplay } from './geometry';

describe('map geometry', () => {
  it('slices a route between two distances with interpolated ends', () => {
    const r = SAMPLE_ECO_ROUTE;
    const line = sliceRoute(r.points, 1000, 2500);
    expect(line.length).toBeGreaterThan(2);
    let len = 0;
    for (let i = 1; i < line.length; i++) len += haversineM(line[i - 1], line[i]);
    expect(len).toBeGreaterThan(1450);
    expect(len).toBeLessThan(1550);
    expect(sliceRoute(r.points, 2000, 2000)).toEqual([]);
  });

  it('computes bounds over routes and extra points, ignoring empty slots', () => {
    const b = boundsOf([SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE], [{ lat: NaN, lng: NaN }])!;
    expect(b.south).toBeLessThan(b.north);
    expect(b.west).toBeLessThan(b.east);
    expect(boundsOf([], [{ lat: NaN, lng: 1 }])).toBeUndefined();
    expect(boundsOf([], [{ lat: 40, lng: -100 }])).toEqual({ south: 40, north: 40, west: -100, east: -100 });
  });

  it('thins long lines but keeps both ends', () => {
    const pts = Array.from({ length: 10_000 }, (_, i) => ({ lat: 37 + i * 1e-5, lng: -122 }));
    const thin = thinForDisplay(pts, 1000);
    expect(thin.length).toBeLessThanOrEqual(1001);
    expect(thin[0]).toBe(pts[0]);
    expect(thin.at(-1)).toBe(pts.at(-1));
    expect(isFiniteLatLng({ lat: 1, lng: NaN })).toBe(false);
  });
});
