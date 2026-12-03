import { describe, expect, it } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../shared/fixtures/routes';
import { haversineM } from '../../shared/geo';
import type { TrafficControl } from '../../shared/types';
import { boundsOf, isFiniteLatLng, selectControlsForDisplay, sliceRoute, thinForDisplay } from './geometry';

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

  describe('selectControlsForDisplay', () => {
    function makeControls(count: number, kindForIndex: (i: number) => TrafficControl['kind'] = () => 'signal'): TrafficControl[] {
      return Array.from({ length: count }, (_, i) => ({
        lat: 37.4 + i * 0.001,
        lng: -122.2 + i * 0.001,
        distanceM: (i + 1) * 100,
        kind: kindForIndex(i),
      }));
    }

    it('returns all finite controls when controls.length <= 40 regardless of zoom', () => {
      const forty = makeControls(40);
      expect(selectControlsForDisplay(undefined, 10)).toEqual([]);
      expect(selectControlsForDisplay([], 10)).toEqual([]);
      expect(selectControlsForDisplay(forty, 8)).toHaveLength(40);
      expect(selectControlsForDisplay(forty, 15, { south: 0, west: 0, north: 1, east: 1 })).toHaveLength(40);
    });

    it('thins to <= 40 at overview zoom (< 13) and prefers higher-priority controls', () => {
      const controls = makeControls(100, (i) => (i % 2 === 0 ? 'yield' : 'signal'));
      const out = selectControlsForDisplay(controls, 11);
      expect(out.length).toBeLessThanOrEqual(40);
      expect(out.length).toBeGreaterThan(0);
      for (let i = 1; i < out.length; i++) {
        expect(out[i].distanceM).toBeGreaterThanOrEqual(out[i - 1].distanceM);
      }
      // Every bucket contains at least one signal and one yield, so signals win over yields.
      expect(out.every((c) => c.kind === 'signal')).toBe(true);
    });

    it('filters to viewport bounds and caps at maxZoomed when zoom >= 13', () => {
      const controls = makeControls(120);
      const tightBounds = { south: 37.41, north: 37.43, west: -122.19, east: -122.17 };
      const inBounds = selectControlsForDisplay(controls, 14, tightBounds);
      expect(inBounds.length).toBeGreaterThan(0);
      expect(inBounds.length).toBeLessThan(30);
      for (const c of inBounds) {
        expect(c.lat).toBeGreaterThanOrEqual(tightBounds.south);
        expect(c.lat).toBeLessThanOrEqual(tightBounds.north);
        expect(c.lng).toBeGreaterThanOrEqual(tightBounds.west);
        expect(c.lng).toBeLessThanOrEqual(tightBounds.east);
      }

      const wideBounds = { south: 37.0, north: 38.0, west: -123.0, east: -121.0 };
      const capped = selectControlsForDisplay(controls, 14, wideBounds);
      expect(capped).toHaveLength(80);
    });
  });
});
