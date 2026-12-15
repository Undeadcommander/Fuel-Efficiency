import { describe, expect, it } from 'vitest';
import { SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../shared/fixtures/drives';
import { destination, withCumulativeDistance } from '../../shared/geo';
import type { MyDrive } from '../../shared/api';
import type { LatLng, SpiritedDrive } from '../../shared/types';
import { buildDrivenRoadIndex, drivenOverlapPct, MOSTLY_DRIVEN_THRESHOLD_PCT } from './drivenOverlap';

const ORIGIN: LatLng = { lat: 37.23, lng: -121.97 };

function makeLine(start: LatLng, bearing: number, lengthM: number, count: number): LatLng[] {
  return Array.from({ length: count }, (_, i) => destination(start, bearing, (lengthM * i) / (count - 1)));
}

function makeMyDrive(id: string, points: LatLng[], drivenCount: number): MyDrive {
  const drive: SpiritedDrive = {
    ...SAMPLE_TWISTY_DRIVE,
    id,
    route: { ...SAMPLE_TWISTY_DRIVE.route, id, points: withCumulativeDistance(points) },
  };
  return { id, drive, saved: true, drivenCount, updatedAt: 1 };
}

describe('drivenOverlap', () => {
  it('ignores saved-only drives that have never been marked driven', () => {
    const savedOnly = makeMyDrive('d1', SAMPLE_TWISTY_DRIVE.route.points, 0);
    const idx = buildDrivenRoadIndex([savedOnly]);
    expect(idx.drivenDrives).toBe(0);
    expect(drivenOverlapPct(SAMPLE_TWISTY_DRIVE.route.points, idx)).toBe(0);
  });

  it('reports 100% for the same route and handles thinned saved paths without gaps', () => {
    // Saved path has only 6 vertices over 5 km (1 km spacing), while candidate has 51 vertices (100 m spacing).
    const thinned = makeLine(ORIGIN, 0, 5_000, 6);
    const dense = makeLine(ORIGIN, 0, 5_000, 51);
    const idx = buildDrivenRoadIndex([makeMyDrive('d1', thinned, 1)]);
    expect(idx.drivenDrives).toBe(1);
    expect(drivenOverlapPct(dense, idx)).toBe(100);
  });

  it('matches opposite lanes offset by ~25 m and ignores parallel roads 300 m away', () => {
    const driven = makeLine(ORIGIN, 0, 4_000, 21);
    const oppositeLane = makeLine(destination(ORIGIN, 90, 25), 0, 4_000, 21).reverse();
    const parallelRoad = makeLine(destination(ORIGIN, 90, 300), 0, 4_000, 21);
    const idx = buildDrivenRoadIndex([makeMyDrive('d1', driven, 2)]);
    expect(drivenOverlapPct(oppositeLane, idx)).toBe(100);
    expect(drivenOverlapPct(parallelRoad, idx)).toBe(0);
  });

  it('measures partial overlap accurately by distance', () => {
    // Driven: 0..2 km north. Candidate: 0..4 km north -> 50% overlap.
    const driven = makeLine(ORIGIN, 0, 2_000, 11);
    const candidate = makeLine(ORIGIN, 0, 4_000, 21);
    const idx = buildDrivenRoadIndex([makeMyDrive('d1', driven, 1)]);
    const pct = drivenOverlapPct(candidate, idx);
    expect(pct).toBeGreaterThanOrEqual(48);
    expect(pct).toBeLessThanOrEqual(53);
    expect(pct).toBeLessThan(MOSTLY_DRIVEN_THRESHOLD_PCT);
  });

  it('combines multiple driven drives into one index', () => {
    const firstHalf = makeLine(ORIGIN, 0, 2_000, 11);
    const secondHalf = makeLine(destination(ORIGIN, 0, 2_000), 0, 2_000, 11);
    const whole = makeLine(ORIGIN, 0, 4_000, 21);
    const idx = buildDrivenRoadIndex([makeMyDrive('a', firstHalf, 1), makeMyDrive('b', secondHalf, 1)]);
    expect(drivenOverlapPct(whole, idx)).toBe(100);
    // Unrelated fixture in a different spot stays low.
    expect(drivenOverlapPct(SAMPLE_SWEEPER_DRIVE.route.points, idx)).toBeLessThan(10);
  });
});
