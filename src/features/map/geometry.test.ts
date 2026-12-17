import { describe, expect, it } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE } from '../../shared/fixtures/routes';
import { haversineM } from '../../shared/geo';
import type { DrivingCue, TrafficControl } from '../../shared/types';
import {
  boundsOf,
  quantizeBounds,
  sameBounds,
  controlMarkerKey,
  isFiniteLatLng,
  nearestLineAt,
  segmentDistancePx,
  selectControlsForDisplay,
  selectCuesForDisplay,
  sliceRoute,
  stableCueKeys,
  thinForDisplay,
} from './geometry';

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

    it('a null distance on the last control does not collapse the thinning into one marker', () => {
      const controls = makeControls(100);
      (controls[99] as { distanceM: unknown }).distanceM = null;
      (controls[50] as { distanceM: unknown }).distanceM = NaN;
      const out = selectControlsForDisplay(controls, 11);
      expect(out.length).toBeGreaterThan(30); // was 1: every bucket index became NaN
      expect(out.length).toBeLessThanOrEqual(40);
      expect(out.every((c) => Number.isFinite(c.distanceM))).toBe(true);
      expect(out.at(-1)!.distanceM).toBeGreaterThan(9_000);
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

  describe('stable marker keys', () => {
    const controls: TrafficControl[] = Array.from({ length: 200 }, (_, i) => ({
      kind: i % 3 === 0 ? 'stop-sign' : 'signal',
      lat: 37 + i * 0.001,
      lng: -122 - i * 0.001,
      distanceM: i * 100,
    }));

    it('keys a control by route + kind + position, independent of the displayed subset', () => {
      const viewA = { south: 37.0, north: 37.08, west: -122.08, east: -122.0 };
      const viewB = { south: 37.03, north: 37.12, west: -122.12, east: -122.03 };
      const a = selectControlsForDisplay(controls, 14, viewA);
      const b = selectControlsForDisplay(controls, 14, viewB);
      const shared = a.filter((c) => b.includes(c));
      expect(shared.length).toBeGreaterThan(5);
      // Its index in each subset differs, its key does not.
      for (const c of shared) expect(a.indexOf(c)).not.toBe(b.indexOf(c));
      const keysA = new Map(a.map((c) => [c, controlMarkerKey('r1', c)]));
      for (const c of shared) expect(controlMarkerKey('r1', c)).toBe(keysA.get(c));
      expect(new Set(controls.map((c) => controlMarkerKey('r1', c))).size).toBe(controls.length);
      expect(controlMarkerKey('r2', controls[0])).not.toBe(controlMarkerKey('r1', controls[0]));
    });

    it('always keeps the control with an open popup, even when panned past it or thinned out', () => {
      const open = controls[57];
      const keep = (c: TrafficControl) => controlMarkerKey('r1', c) === controlMarkerKey('r1', open);
      const view = { south: 37.1, north: 37.15, west: -122.15, east: -122.1 };
      expect(selectControlsForDisplay(controls, 14, view)).not.toContain(open);
      expect(selectControlsForDisplay(controls, 14, view, 40, 80, keep)).toContain(open);
      const overview = selectControlsForDisplay(controls, 9, undefined, 40, 80, keep);
      expect(overview).toContain(open);
      expect(overview.map((c) => c.distanceM)).toEqual([...overview.map((c) => c.distanceM)].sort((x, y) => x - y));
    });

    it('keys cues by kind + position so renumbered ids keep their keys', () => {
      const cues = [
        { kind: 'coast', atDistanceM: 100.2 },
        { kind: 'brake', atDistanceM: 300 },
        { kind: 'brake', atDistanceM: 300.1 },
      ] as DrivingCue[];
      expect(stableCueKeys(cues)).toEqual(['coast@100', 'brake@300', 'brake@300#1']);
    });
  });

  describe('selectCuesForDisplay', () => {
    const cues: DrivingCue[] = Array.from({ length: 3000 }, (_, i) => ({
      id: `c${i}`,
      kind: i % 10 === 0 ? 'stop' : 'cruise',
      atDistanceM: i * 100,
      lat: 37 + i * 0.0005,
      lng: -122,
      title: '',
      detail: '',
    }));

    it('caps markers at overview zoom, prefers important cues, and keeps the active one', () => {
      const out = selectCuesForDisplay(cues, 8, undefined, 'c1234');
      expect(out.length).toBeLessThanOrEqual(61);
      expect(out.some((c) => c.id === 'c1234')).toBe(true);
      expect(out.filter((c) => c.kind === 'stop').length).toBeGreaterThan(50);
    });

    it('shows only cues in view when zoomed in, capped', () => {
      const view = { south: 37.1, north: 37.2, west: -122.1, east: -121.9 };
      const out = selectCuesForDisplay(cues, 14, view);
      expect(out.length).toBeLessThanOrEqual(120);
      expect(out.every((c) => c.lat >= 37.1 && c.lat <= 37.2)).toBe(true);
      expect(selectCuesForDisplay(cues.slice(0, 20), 8)).toHaveLength(20);
    });
  });

  describe('quantizeBounds', () => {
    const view = { south: 37.4, north: 37.6, west: -122.3, east: -122.1 };

    it('always contains the input bounds', () => {
      const q = quantizeBounds(view);
      expect(q.south).toBeLessThanOrEqual(view.south);
      expect(q.north).toBeGreaterThanOrEqual(view.north);
      expect(q.west).toBeLessThanOrEqual(view.west);
      expect(q.east).toBeGreaterThanOrEqual(view.east);
    });

    it('gives the same bounds for a small pan, so the marker subset is reused', () => {
      const nudged = { south: 37.4005, north: 37.6005, west: -122.2995, east: -122.0995 };
      expect(sameBounds(quantizeBounds(view), quantizeBounds(nudged))).toBe(true);
    });

    it('moves once the view has panned a lot', () => {
      const far = { south: 38.4, north: 38.6, west: -121.3, east: -121.1 };
      expect(sameBounds(quantizeBounds(view), quantizeBounds(far))).toBe(false);
    });

    it('passes degenerate bounds through untouched', () => {
      const flat = { south: 1, north: 1, west: 2, east: 3 };
      expect(quantizeBounds(flat)).toBe(flat);
    });

    it('selects an identical cue subset across a small pan', () => {
      const cues: DrivingCue[] = Array.from({ length: 500 }, (_, i) => ({
        id: `c${i}`,
        kind: 'cruise',
        atDistanceM: i * 100,
        lat: 37.4 + i * 0.0004,
        lng: -122.3 + i * 0.0004,
        title: 't',
        detail: 'd',
      }));
      const a = selectCuesForDisplay(cues, 14, quantizeBounds(view));
      const b = selectCuesForDisplay(cues, 14, quantizeBounds({ south: 37.4005, north: 37.6005, west: -122.2995, east: -122.0995 }));
      expect(b.map((c) => c.id)).toEqual(a.map((c) => c.id));
    });
  });
});

describe('nearestLineAt', () => {
  // Identity projection: x = lng, y = lat (pixels).
  const project = (q: { lat: number; lng: number }) => ({ x: q.lng, y: q.lat });
  const lineA = { key: 'a', points: [{ lat: 0, lng: 0 }, { lat: 0, lng: 100 }] };
  const lineB = { key: 'b', points: [{ lat: 30, lng: 0 }, { lat: 30, lng: 100 }] };

  it('measures distance to a segment, clamped to its ends', () => {
    expect(segmentDistancePx({ x: 50, y: 10 }, { x: 0, y: 0 }, { x: 100, y: 0 })).toBeCloseTo(10);
    expect(segmentDistancePx({ x: 110, y: 0 }, { x: 0, y: 0 }, { x: 100, y: 0 })).toBeCloseTo(10);
    expect(segmentDistancePx({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBeCloseTo(5);
  });

  it('picks the closest line within the tolerance, and nothing beyond it', () => {
    expect(nearestLineAt({ x: 50, y: 12 }, [lineA, lineB], 20, project)).toEqual({ key: 'a', distancePx: 12 });
    expect(nearestLineAt({ x: 50, y: 20 }, [lineA, lineB], 20, project)?.key).toBe('b');
    expect(nearestLineAt({ x: 50, y: 15 }, [lineA, lineB], 10, project)).toBeUndefined();
  });

  it('skips segments outside the near box without projecting them, but still finds one crossing it', () => {
    let calls = 0;
    const counting = (q: { lat: number; lng: number }) => {
      calls += 1;
      return project(q);
    };
    const far = { key: 'far', points: Array.from({ length: 50 }, (_, i) => ({ lat: 500, lng: i * 10 })) };
    const near = { south: -20, north: 20, west: 30, east: 70 };
    expect(nearestLineAt({ x: 50, y: 5 }, [far, lineA], 20, counting, near)?.key).toBe('a');
    expect(calls).toBeLessThan(10); // the far line's 49 segments are culled
  });

  it('ignores non-finite points', () => {
    const broken = { key: 'x', points: [{ lat: NaN, lng: 0 }, { lat: 0, lng: 40 }, { lat: 0, lng: 60 }] };
    expect(nearestLineAt({ x: 50, y: 3 }, [broken], 10, project)).toEqual({ key: 'x', distancePx: 3 });
  });
});
