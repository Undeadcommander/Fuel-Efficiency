import { describe, expect, it } from 'vitest';
import { withCumulativeDistance } from '../../src/shared/geo';
import {
  isPopulatedAt,
  populatedShareAround,
  populatedShareOfPath,
  populatedShareOfRoute,
  populationClassAt,
  type PopulatedTest,
} from './populationGrid';

describe('populationClassAt (2020 Census grid)', () => {
  it('rates dense cities as urban', () => {
    expect(populationClassAt({ lat: 40.758, lng: -73.985 })).toBe(3); // Midtown Manhattan
    expect(populationClassAt({ lat: 21.307, lng: -157.858 })).toBe(3); // Honolulu
    expect(populationClassAt({ lat: 61.217, lng: -149.9 })).toBe(3); // Anchorage
  });

  it('rates empty back country as unpopulated', () => {
    expect(populationClassAt({ lat: 36.5, lng: -117.1 })).toBe(0); // Death Valley
    expect(populationClassAt({ lat: 37.3, lng: -122.17 })).toBe(0); // Skyline Blvd ridge
    expect(populationClassAt({ lat: 35.47, lng: -83.92 })).toBe(0); // US-129 "Tail of the Dragon"
    expect(isPopulatedAt({ lat: 38.5, lng: -99.5 })).toBe(false); // rural Kansas
  });

  it('counts small towns as populated', () => {
    expect(isPopulatedAt({ lat: 30.275, lng: -98.872 })).toBe(true); // Fredericksburg, TX
    expect(isPopulatedAt({ lat: 38.879, lng: -99.327 })).toBe(true); // Hays, KS
  });

  it('returns 0 for points outside the grid or invalid input', () => {
    expect(populationClassAt({ lat: 10, lng: -100 })).toBe(0);
    expect(populationClassAt({ lat: 40, lng: 10 })).toBe(0);
    expect(populationClassAt({ lat: Number.NaN, lng: -100 })).toBe(0);
  });
});

/** Everything east of -100 is "populated". */
const eastIsTown: PopulatedTest = (p) => p.lng > -100;

describe('population shares', () => {
  const route = withCumulativeDistance([
    { lat: 40, lng: -100.2 },
    { lat: 40, lng: -99.8 },
  ]);

  it('measures the share of a route inside populated cells', () => {
    expect(populatedShareOfRoute(route, { isPopulated: eastIsTown })).toBeCloseTo(0.5, 1);
    expect(populatedShareOfRoute(route, { isPopulated: () => false })).toBe(0);
  });

  it('can leave out the ends of a route', () => {
    const outAndBack = withCumulativeDistance([
      { lat: 40, lng: -99.9 }, // starts in town
      { lat: 40, lng: -100.3 },
      { lat: 40, lng: -99.9 },
    ]);
    const whole = populatedShareOfRoute(outAndBack, { isPopulated: eastIsTown });
    const skipped = populatedShareOfRoute(outAndBack, { isPopulated: eastIsTown, skipEndsM: 9_000 });
    expect(whole).toBeGreaterThan(0.2);
    expect(skipped).toBe(0);
  });

  it('handles degenerate routes', () => {
    expect(populatedShareOfRoute([])).toBe(0);
    expect(populatedShareOfRoute(withCumulativeDistance([{ lat: 40, lng: -100 }]))).toBe(0);
  });

  it('measures straight paths and neighborhoods', () => {
    expect(populatedShareOfPath([{ lat: 40, lng: -100.2 }, { lat: 40, lng: -99.8 }], eastIsTown)).toBeCloseTo(0.5, 1);
    expect(populatedShareAround({ lat: 40, lng: -101 }, 1500, eastIsTown)).toBe(0);
    expect(populatedShareAround({ lat: 40, lng: -99 }, 1500, eastIsTown)).toBe(1);
  });
});
