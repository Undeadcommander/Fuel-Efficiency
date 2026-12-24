import { describe, expect, it } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE, SAMPLE_THRILLING_ROUTE } from '../../src/shared/fixtures/routes';
import { CIVIC_2020 } from '../../src/shared/fixtures/vehicles';
import { mphToMs } from '../../src/shared/units';
import type { RoadSection } from '../../src/shared/types';
import {
  buildRoadSections,
  cardinal,
  completeSpeedLimits,
  curviness,
  dedupeRoutes,
  labelFromShares,
  mergeIntervals,
  normalizeRef,
  overlapFraction,
  redactUrl,
  roadKindAt,
  roadShares,
  roughFuelUse,
  sameRoute,
  shortRoadName,
  TtlLru,
  uniquifyLabels,
} from './routingShared';

const contiguous = (sections: Array<{ startDistanceM: number; endDistanceM: number }>, length: number) => {
  expect(sections[0].startDistanceM).toBe(0);
  for (let i = 1; i < sections.length; i++) expect(sections[i].startDistanceM).toBeCloseTo(sections[i - 1].endDistanceM, 6);
  expect(sections.at(-1)!.endDistanceM).toBeCloseTo(length, 6);
};

describe('road names and labels', () => {
  it('normalizes refs and shortens names', () => {
    expect(normalizeRef('I 280')).toBe('I-280');
    expect(normalizeRef('Interstate 5')).toBe('I-5');
    expect(normalizeRef('US 101;CA 82')).toBe('US-101');
    expect(normalizeRef('CA 92')).toBe('CA-92');
    expect(normalizeRef('I-80 Business')).toBe('I-80 Business');
    expect(shortRoadName('North Shoreline Boulevard')).toBe('N Shoreline Blvd');
  });

  it('signs directions like US highways do', () => {
    expect(cardinal('I-5', 1, 0.2)).toBe('N');
    expect(cardinal('I-80', -0.1, -2)).toBe('W');
    expect(cardinal('I-80', 3, 0.1)).toBe('E'); // even primary interstates are E/W even when heading north
    expect(cardinal('CA-92', 1, 0.1)).toBe('E');
    expect(cardinal('I-880', -0.6, 0.4)).toBe('S'); // 3-digit spur: dominant axis
    expect(cardinal('I-280', 0.4, -0.45)).toBe('N'); // diagonal: N/S favored
    expect(cardinal(undefined, 0.01, 1)).toBe('E');
  });

  it('labels by the road carrying most distance and uniquifies duplicates', () => {
    const pts = SAMPLE_ECO_ROUTE.points;
    const shares = roadShares(
      [
        { ref: 'I 280', startDistanceM: 4000, endDistanceM: 16500 },
        { name: 'El Camino Real', startDistanceM: 0, endDistanceM: 4000 },
      ],
      pts,
    );
    expect(shares[0].display).toMatch(/^I-280 [NSEW]$/);
    expect(labelFromShares(shares, SAMPLE_ECO_ROUTE.lengthM, 'x')).toMatch(/^Via I-280 /);
    expect(labelFromShares([], 100, 'Fallback')).toBe('Fallback');

    const a = roadShares(
      [
        { ref: 'US 101', startDistanceM: 0, endDistanceM: 9000 },
        { name: 'Page Mill Road', startDistanceM: 9000, endDistanceM: 12000 },
      ],
      pts,
    );
    const b = roadShares(
      [
        { ref: 'US 101', startDistanceM: 0, endDistanceM: 9000 },
        { name: 'Oregon Expressway', startDistanceM: 9000, endDistanceM: 12000 },
      ],
      pts,
    );
    const labels = uniquifyLabels([
      { label: 'Via US-101 N', shares: a },
      { label: 'Via US-101 N', shares: b },
    ]);
    expect(labels[0]).toBe('Via US-101 N & Page Mill Rd');
    expect(labels[1]).toBe('Via US-101 N & Oregon Expy');
    expect(uniquifyLabels([{ label: 'X', shares: [] }, { label: 'X', shares: [] }])).toEqual(['X', 'X (2)']);
  });
});

describe('sections', () => {
  it('merges intervals', () => {
    // Gaps up to 1 m are joined (rounding); bigger gaps stay separate.
    expect(mergeIntervals([{ start: 5, end: 10 }, { start: 0, end: 3 }, { start: 10.5, end: 12 }])).toEqual([
      { start: 0, end: 3 },
      { start: 5, end: 12 },
    ]);
  });

  it('builds a contiguous motorway > urban > rural partition plus overlays', () => {
    const s = buildRoadSections(10_000, {
      motorway: [{ start: 3000, end: 7000 }],
      urban: [{ start: 0, end: 4000 }, { start: 8000, end: 10_000.3 }],
      toll: [{ start: 5000, end: 6000 }],
    });
    const base = s.filter((x) => ['motorway', 'urban', 'rural'].includes(x.kind));
    contiguous(base, 10_000);
    expect(base.map((x) => x.kind)).toEqual(['urban', 'motorway', 'rural', 'urban']);
    expect(s.find((x) => x.kind === 'toll')).toMatchObject({ startDistanceM: 5000, endDistanceM: 6000 });
    expect(roadKindAt(s, 5500)).toBe('motorway');
    expect(roadKindAt(s, 7500)).toBe('rural');
  });

  it('fills speed-limit gaps conservatively and covers the whole route', () => {
    const roads: RoadSection[] = [
      { startDistanceM: 0, endDistanceM: 2000, kind: 'urban' },
      { startDistanceM: 2000, endDistanceM: 8000, kind: 'motorway' },
      { startDistanceM: 8000, endDistanceM: 10_000, kind: 'rural' },
    ];
    const { sections, estimatedM } = completeSpeedLimits(
      [{ startDistanceM: 2500, endDistanceM: 7000, limitMs: mphToMs(65) }],
      roads,
      10_000,
    );
    contiguous(sections, 10_000);
    expect(estimatedM).toBeCloseTo(5500, 3);
    const at = (d: number) => sections.find((s) => d >= s.startDistanceM && d < s.endDistanceM)!.limitMs;
    expect(at(1000)).toBeCloseTo(mphToMs(25), 6);
    expect(at(2200)).toBeCloseTo(mphToMs(55), 6);
    expect(at(5000)).toBeCloseTo(mphToMs(65), 6);
    expect(at(9000)).toBeCloseTo(mphToMs(45), 6);
  });
});

describe('route comparison', () => {
  it('detects identical and different geometries', () => {
    expect(overlapFraction(SAMPLE_ECO_ROUTE.points, SAMPLE_ECO_ROUTE.points)).toBe(1);
    expect(sameRoute(SAMPLE_ECO_ROUTE, { ...SAMPLE_ECO_ROUTE, id: 'copy' })).toBe(true);
    expect(sameRoute(SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE)).toBe(false);
    const kept = dedupeRoutes([SAMPLE_ECO_ROUTE, { ...SAMPLE_ECO_ROUTE, id: 'dup' }, SAMPLE_FASTEST_ROUTE]);
    expect(kept.map((r) => r.id)).toEqual(['sample-eco', 'sample-fastest']);
  });

  it('rates the twisty sample as curvier and estimates fuel', () => {
    expect(curviness(SAMPLE_THRILLING_ROUTE.points)).toBeGreaterThan(curviness(SAMPLE_FASTEST_ROUTE.points) * 2);
    const liters = roughFuelUse(SAMPLE_ECO_ROUTE, CIVIC_2020);
    // ~20 km at 4.5-6.5 L/100km
    expect(liters).toBeGreaterThan(0.7);
    expect(liters).toBeLessThan(2);
  });
});

describe('utilities', () => {
  it('redacts keys from URLs', () => {
    expect(redactUrl('https://api.tomtom.com/x?key=SECRET&a=1')).toBe('https://api.tomtom.com/x?key=***&a=1');
    expect(redactUrl('https://x?a=1&apiKey=abc')).toBe('https://x?a=1&apiKey=***');
  });

  it('LRU evicts by count, bytes and age', () => {
    const c = new TtlLru<string>(2, 1000, 10, (v) => v.length);
    c.set('a', 'aaaa');
    c.set('b', 'bbbb');
    expect(c.get('a')).toBe('aaaa'); // refresh a
    c.set('c', 'cc');
    expect(c.get('b')).toBeUndefined();
    c.set('d', 'dddddddd'); // over the byte budget -> evicts older entries
    expect(c.get('a')).toBeUndefined();
    c.set('f', 'far too big for it'); // never fits: kept out, and nothing is thrown out for it
    expect(c.get('f')).toBeUndefined();
    expect(c.get('d')).toBe('dddddddd');
    c.set('e', 'e', -1);
    expect(c.get('e')).toBeUndefined();
  });
});
