import { describe, expect, it } from 'vitest';
import { destination, withCumulativeDistance } from '../../src/shared/geo';
import { SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../src/shared/fixtures/drives';
import { mphToMs } from '../../src/shared/units';
import type { LatLng, Maneuver, RouteCandidate } from '../../src/shared/types';
import { analyzeCharacter, computeRoadCharacter, findCorners, findHighlights, funScoreOf, roadNameLookup } from './roadCharacter';

const START = { lat: 37.2, lng: -122 };

function routeFrom(coords: Array<LatLng & { elevationM?: number }>, extra: Partial<RouteCandidate> = {}): RouteCandidate {
  const points = withCumulativeDistance(coords);
  const lengthM = points.at(-1)!.distanceM;
  return {
    id: 'r',
    flavor: 'thrilling',
    label: 'Test',
    points,
    lengthM,
    travelTimeS: lengthM / 20,
    noTrafficTravelTimeS: lengthM / 20,
    trafficDelayS: 0,
    departureTime: '2026-12-04T18:00:00.000Z',
    arrivalTime: '2026-12-04T19:00:00.000Z',
    traffic: [],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: mphToMs(45) }],
    maneuvers: [],
    roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'rural' }],
    dataSource: 'simulated',
    ...extra,
  };
}

/** Walks `steps` of `stepM` from `from` on `heading`, turning `turnPerStep` degrees each step. */
function walk(from: LatLng, heading: number, steps: number, stepM: number, turnPerStep = 0): { pts: LatLng[]; heading: number } {
  const pts: LatLng[] = [];
  let p = from;
  let h = heading;
  for (let i = 0; i < steps; i++) {
    h += turnPerStep;
    p = destination(p, h, stepM);
    pts.push(p);
  }
  return { pts, heading: h };
}

/** Straights joined by alternating left/right bends of `radiusM` turning `angleDeg` each. */
function bendyRoad(radiusM: number, angleDeg: number, bends: number, straightM = 300): LatLng[] {
  const out: LatLng[] = [START];
  let h = 0;
  const stepM = 5;
  for (let b = 0; b < bends; b++) {
    const s = walk(out[out.length - 1], h, Math.round(straightM / stepM), stepM);
    out.push(...s.pts);
    const arcSteps = Math.max(2, Math.round(((angleDeg * Math.PI) / 180) * radiusM / stepM));
    const sign = b % 2 === 0 ? 1 : -1;
    const a = walk(out[out.length - 1], h, arcSteps, stepM, (sign * angleDeg) / arcSteps);
    out.push(...a.pts);
    h = a.heading;
  }
  out.push(...walk(out[out.length - 1], h, 60, stepM).pts);
  return out;
}

describe('findCorners', () => {
  it('finds no corners on a straight road', () => {
    const r = routeFrom([START, ...walk(START, 30, 200, 10).pts]);
    expect(findCorners(r)).toHaveLength(0);
    expect(computeRoadCharacter(r).curvatureDegPerKm).toBeLessThan(5);
  });

  it('classifies hairpins as tight and wide bends as sweepers', () => {
    const tight = findCorners(routeFrom(bendyRoad(25, 150, 6)));
    expect(tight).toHaveLength(6);
    for (const c of tight) {
      expect(c.radiusM).toBeLessThan(60);
      expect(c.turnDeg).toBeGreaterThan(120);
    }
    const sweep = findCorners(routeFrom(bendyRoad(180, 60, 6)));
    expect(sweep).toHaveLength(6);
    for (const c of sweep) {
      expect(c.radiusM).toBeGreaterThan(100);
      expect(c.radiusM).toBeLessThan(300);
    }
  });

  it('ignores gentle drift below the corner threshold', () => {
    expect(findCorners(routeFrom(bendyRoad(400, 15, 6)))).toHaveLength(0);
  });

  it('does not count a turn at a junction as a bend in the road', () => {
    const leg1 = walk(START, 0, 50, 10).pts;
    const leg2 = walk(leg1[leg1.length - 1], 90, 50, 10).pts;
    const coords = [START, ...leg1, ...leg2];
    const junctionAt = withCumulativeDistance(coords)[leg1.length].distanceM;
    const turn: Maneuver = { distanceM: junctionAt, type: 'turn-right', instruction: 'Turn right', likelyStop: true };
    expect(findCorners(routeFrom(coords))).toHaveLength(1);
    expect(findCorners(routeFrom(coords, { maneuvers: [turn] }))).toHaveLength(0);
  });
});

describe('computeRoadCharacter', () => {
  it('ranks the twisty loop above the sweepers loop above the motorway out-and-back', () => {
    const twisty = computeRoadCharacter(SAMPLE_TWISTY_DRIVE.route);
    const sweepers = computeRoadCharacter(SAMPLE_SWEEPER_DRIVE.route);
    const open = computeRoadCharacter(SAMPLE_OPEN_ROAD_DRIVE.route);
    expect(twisty.funScore).toBeGreaterThan(sweepers.funScore);
    expect(sweepers.funScore).toBeGreaterThan(open.funScore);
    expect(twisty.cornersPerKm).toBeGreaterThan(sweepers.cornersPerKm);
    expect(twisty.tightCornerShare).toBeGreaterThan(sweepers.tightCornerShare);
    for (const c of [twisty, sweepers, open]) {
      expect(c.funScore).toBeGreaterThanOrEqual(0);
      expect(c.funScore).toBeLessThanOrEqual(100);
    }
  });

  it('measures elevation, road kinds, limits and stops', () => {
    const c = computeRoadCharacter(SAMPLE_TWISTY_DRIVE.route);
    expect(c.elevationKnown).toBe(true);
    expect(c.elevationRangeM).toBeGreaterThan(550);
    expect(c.elevationRangeM).toBeLessThan(700);
    expect(c.elevationGainM).toBeGreaterThan(550);
    expect(c.maxGradePct).toBeGreaterThan(3);
    expect(c.ruralShare + c.urbanShare + c.motorwayShare).toBeCloseTo(1, 1);
    expect(c.flowBandShare).toBeCloseTo(1, 2);
    expect(c.avgLimitMs).toBeGreaterThan(mphToMs(35));
    expect(c.stopsPer10Km).toBeGreaterThan(0);

    const open = computeRoadCharacter(SAMPLE_OPEN_ROAD_DRIVE.route);
    expect(open.motorwayShare).toBeCloseTo(1, 2);
    expect(open.ruralShare).toBe(0);
  });

  it('reports unknown elevation honestly', () => {
    const r = routeFrom(bendyRoad(100, 60, 4));
    const c = computeRoadCharacter(r);
    expect(c.elevationKnown).toBe(false);
    expect(c.elevationGainM).toBe(0);
    expect(c.maxGradePct).toBe(0);
  });

  it('measures unpaved share and penalizes it', () => {
    const coords = bendyRoad(100, 60, 6);
    const paved = routeFrom(coords);
    const len = paved.lengthM;
    const dirt = routeFrom(coords, {
      roadSections: [
        { startDistanceM: 0, endDistanceM: len, kind: 'rural' },
        { startDistanceM: 0, endDistanceM: len / 2, kind: 'unpaved' },
      ],
    });
    const c = computeRoadCharacter(dirt);
    expect(c.unpavedShare).toBeCloseTo(0.5, 1);
    expect(c.ruralShare).toBeCloseTo(0.5, 1);
    expect(c.funScore).toBeLessThan(computeRoadCharacter(paved).funScore);
  });

  it('scores penalties monotonically', () => {
    const base = computeRoadCharacter(SAMPLE_SWEEPER_DRIVE.route);
    const len = SAMPLE_SWEEPER_DRIVE.route.lengthM;
    const { funScore: _f, ...rest } = base;
    expect(funScoreOf({ ...rest, stopsPer10Km: 8 }, len)).toBeLessThan(base.funScore);
    expect(funScoreOf({ ...rest, motorwayShare: 0.6, ruralShare: 0.25 }, len)).toBeLessThan(base.funScore);
    expect(funScoreOf({ ...rest, cornersPerKm: rest.cornersPerKm * 2 }, len)).toBeGreaterThanOrEqual(base.funScore);
  });
});

describe('findHighlights', () => {
  it('finds the twisty and elevation stretches of the mountain loop, in route order', () => {
    const route = SAMPLE_TWISTY_DRIVE.route;
    const h = findHighlights(route, analyzeCharacter(route));
    expect(h.length).toBeGreaterThan(0);
    expect(h.length).toBeLessThanOrEqual(5);
    const kinds = new Set(h.map((x) => x.kind));
    expect(kinds.has('twisty') || kinds.has('sweepers')).toBe(true);
    expect(kinds.has('climb') || kinds.has('descent')).toBe(true);
    for (let i = 1; i < h.length; i++) expect(h[i].startDistanceM).toBeGreaterThanOrEqual(h[i - 1].startDistanceM);
    for (const x of h) {
      expect(x.endDistanceM).toBeGreaterThan(x.startDistanceM);
      expect(x.description).toMatch(/mi/);
      expect(Number.isFinite(x.lat) && Number.isFinite(x.lng)).toBe(true);
    }
  });

  it('names the road from the maneuvers when no road stretches are given', () => {
    const h = findHighlights(SAMPLE_TWISTY_DRIVE.route);
    expect(h.some((x) => x.road === 'Old Santa Cruz Hwy' || x.road === 'Summit Rd')).toBe(true);
  });

  it('finds nothing twisty on a straight motorway', () => {
    const h = findHighlights(SAMPLE_OPEN_ROAD_DRIVE.route);
    expect(h.some((x) => x.kind === 'twisty' || x.kind === 'sweepers')).toBe(false);
  });

  it('returns no highlights for a very short route', () => {
    expect(findHighlights(routeFrom([START, ...walk(START, 0, 20, 10).pts]))).toEqual([]);
  });
});

describe('roadNameLookup monotonic cursor', () => {
  it('handles forward and backward distance queries identically', () => {
    const r = SAMPLE_TWISTY_DRIVE.route;
    const stretches = [
      { name: 'Alpha Rd', startDistanceM: 0, endDistanceM: 2000 },
      { ref: 'CA 9', startDistanceM: 2000, endDistanceM: 5000 },
      { name: 'Beta Ln', startDistanceM: 5000, endDistanceM: r.lengthM },
    ];
    const nameAt = roadNameLookup(r, stretches);
    expect(nameAt(500)).toBe('Alpha Rd');
    expect(nameAt(3000)).toBe('CA 9');
    expect(nameAt(6000)).toBe('Beta Ln');
    // Backward query resets cursors cleanly
    expect(nameAt(1000)).toBe('Alpha Rd');
    expect(nameAt(2500)).toBe('CA 9');
  });
});
