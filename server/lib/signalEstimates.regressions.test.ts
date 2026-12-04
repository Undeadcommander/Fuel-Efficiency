import { describe, expect, it } from 'vitest';
import { withCumulativeDistance } from '../../src/shared/geo';
import type { LatLng, Maneuver, ManeuverType, RouteCandidate } from '../../src/shared/types';
import {
  applySignalEstimates,
  estimateSignal,
  isInNyc,
  localTimeAtLight,
  movementAtControl,
  type LightOsmFeatures,
  type SignalMovement,
  type TimeRegime,
} from './signalEstimates';

const SF: LatLng = { lat: 37.7749, lng: -122.4194 };
const TIMES_SQUARE: LatLng = { lat: 40.758, lng: -73.9855 };

function maneuver(type: ManeuverType, distanceM: number): Maneuver {
  return { distanceM, type, instruction: type, likelyStop: false };
}

function makeManhattanRoute(maneuvers: Maneuver[]): RouteCandidate {
  const coords: LatLng[] = [
    { lat: 40.755, lng: -73.9855 },
    { lat: 40.761, lng: -73.9855 },
  ];
  const points = withCumulativeDistance(coords);
  const lengthM = points.at(-1)?.distanceM ?? 0;
  return {
    id: 'manhattan-test-route',
    flavor: 'eco',
    label: 'Manhattan test route',
    points,
    lengthM,
    travelTimeS: Math.round(lengthM / 10),
    noTrafficTravelTimeS: Math.round(lengthM / 10),
    trafficDelayS: 0,
    departureTime: '2026-12-02T17:00:00Z',
    arrivalTime: '2026-12-02T17:05:00Z',
    traffic: [],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: 11.2 }],
    maneuvers,
    roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'urban' }],
    dataSource: 'tomtom',
    trafficControls: [{ lat: TIMES_SQUARE.lat, lng: TIMES_SQUARE.lng, distanceM: 300, kind: 'signal' }],
  };
}

describe('C11 NYC polygon', () => {
  it.each<[string, LatLng]>([
    ['Floral Park', { lat: 40.7237, lng: -73.7051 }],
    ['Elmont', { lat: 40.7009, lng: -73.713 }],
    ['Belmont Park', { lat: 40.7146, lng: -73.723 }],
    ['Valley Stream', { lat: 40.6643, lng: -73.7085 }],
    ['New Hyde Park', { lat: 40.7351, lng: -73.6879 }],
    ['Inwood NY', { lat: 40.622, lng: -73.7468 }],
    ['Lake Success', { lat: 40.7706, lng: -73.7176 }],
  ])('%s is outside NYC', (_name, p) => {
    expect(isInNyc(p)).toBe(false);
  });

  it.each<[string, LatLng]>([
    ['Glen Oaks', { lat: 40.7471, lng: -73.7118 }],
    ['Bellerose Queens', { lat: 40.733, lng: -73.718 }],
    ['Queens Village', { lat: 40.7177, lng: -73.7365 }],
    ['Rosedale', { lat: 40.6615, lng: -73.74 }],
    ['Laurelton', { lat: 40.67, lng: -73.747 }],
    ['Little Neck', { lat: 40.763, lng: -73.732 }],
    ['Far Rockaway', { lat: 40.6, lng: -73.755 }],
    ['Times Square', TIMES_SQUARE],
  ])('%s is inside NYC', (_name, p) => {
    expect(isInNyc(p)).toBe(true);
  });
});

describe('C12 turn-on-red sources by movement', () => {
  const baseInput = {
    kind: 'signal' as const,
    lat: TIMES_SQUARE.lat,
    lng: TIMES_SQUARE.lng,
    regime: 'midday' as const,
    turnOnRed: 'prohibited' as const,
    turnOnRedSource: 'city-rule' as const,
    features: { routeHighway: 'primary', crossHighway: 'secondary' },
  };

  it('excludes city-rule from sources for straight and left movements', () => {
    expect(estimateSignal({ ...baseInput, movement: 'straight' }).sources).toEqual(['osm']);
    expect(estimateSignal({ ...baseInput, movement: 'left' }).sources).toEqual(['osm']);
  });

  it('includes city-rule in sources for right movement', () => {
    expect(estimateSignal({ ...baseInput, movement: 'right' }).sources).toContain('city-rule');
  });

  it('omits city-rule via applySignalEstimates when Manhattan route goes straight through a signal', () => {
    const route = makeManhattanRoute([maneuver('depart', 0), maneuver('arrive', 667)]);
    applySignalEstimates(route, { now: new Date('2026-12-02T17:00:00Z') });
    const control = route.trafficControls?.[0];
    expect(control?.estimate).toBeDefined();
    expect(control?.estimate?.sources).not.toContain('city-rule');
  });
});

describe('C13 early-morning regime', () => {
  it.each<[string, string, string]>([
    ['06:00 local (Wed)', '2026-12-02T14:00:00Z', 'early-morning'],
    ['05:30 local (Wed)', '2026-12-02T13:30:00Z', 'early-morning'],
    ['20:00 local (Wed)', '2026-12-03T04:00:00Z', 'evening'],
    ['07:30 local (Wed)', '2026-12-02T15:30:00Z', 'am-peak'],
    ['04:30 local (Wed)', '2026-12-02T12:30:00Z', 'late-night'],
  ])('classifies SF %s as %s', (_label, iso, expected) => {
    expect(localTimeAtLight(new Date(iso), SF).regime).toBe(expected);
  });

  it('labels early-morning intersection signals as early morning, not evening', () => {
    const est = estimateSignal({
      kind: 'signal',
      lat: SF.lat,
      lng: SF.lng,
      movement: 'straight',
      regime: 'early-morning' as never,
      features: { routeHighway: 'secondary', crossHighway: 'residential' },
    });
    expect(est.basis).toContain('early morning');
    expect(est.basis).not.toContain('evening');
  });

  it('labels early-morning pedestrian signals as early morning', () => {
    const est = estimateSignal({
      kind: 'pedestrian-signal',
      lat: SF.lat,
      lng: SF.lng,
      movement: 'straight',
      regime: 'early-morning' as never,
    });
    expect(est.basis).toContain('early morning');
  });
});

describe('C14 late-night minor street and waitS caps', () => {
  it('reduces minor-onto-major straight redChance at late-night below midday and <= 0.5', () => {
    const features: LightOsmFeatures = { routeHighway: 'residential', crossHighway: 'primary' };
    const midday = estimateSignal({
      kind: 'signal',
      lat: SF.lat,
      lng: SF.lng,
      movement: 'straight',
      regime: 'midday',
      features,
    });
    const lateNight = estimateSignal({
      kind: 'signal',
      lat: SF.lat,
      lng: SF.lng,
      movement: 'straight',
      regime: 'late-night',
      features,
    });
    expect(lateNight.redChance).toBeLessThan(midday.redChance);
    expect(lateNight.redChance).toBeLessThanOrEqual(0.5);
  });

  it('keeps waitS within [5, 70] and redChance within [0.05, 0.9], and late-night waitS <= 53.8', () => {
    const movements: SignalMovement[] = ['straight', 'left'];
    const regimes: TimeRegime[] = ['am-peak', 'pm-peak', 'midday', 'evening', 'weekend', 'late-night'];
    const featureSets: LightOsmFeatures[] = [
      { routeHighway: 'primary', crossHighway: 'primary', routeLanes: 3, crossLanes: 3 },
      { routeHighway: 'residential', crossHighway: 'primary' },
      { routeHighway: 'tertiary', crossHighway: 'tertiary' },
    ];
    for (const movement of movements) {
      for (const regime of regimes) {
        for (const features of featureSets) {
          const est = estimateSignal({
            kind: 'signal',
            lat: SF.lat,
            lng: SF.lng,
            movement,
            regime,
            features,
          });
          expect(est.waitS).toBeGreaterThanOrEqual(5);
          expect(est.waitS).toBeLessThanOrEqual(70);
          expect(est.redChance).toBeGreaterThanOrEqual(0.05);
          expect(est.redChance).toBeLessThanOrEqual(0.9);
          if (regime === 'late-night') {
            expect(est.waitS).toBeLessThanOrEqual(53.8);
          }
        }
      }
    }
  });
});

describe('C15 movementAtControl nearest and tie-breaking', () => {
  it('breaks exact midpoint ties in favor of the later signal', () => {
    const m = [maneuver('turn-right', 1040)];
    expect(movementAtControl(m, 1000, [1000, 1080])).toBe('straight');
    expect(movementAtControl(m, 1080, [1000, 1080])).toBe('right');
  });

  it('assigns a maneuver to the nearer signal when distances differ', () => {
    const m = [maneuver('turn-right', 1030)];
    expect(movementAtControl(m, 1000, [1000, 1080])).toBe('right');
    expect(movementAtControl(m, 1080, [1000, 1080])).toBe('straight');
  });
});

describe('C16 keep-right and keep-left radius', () => {
  it('does not match keep-right 60 m before a light, but matches keep-right at 1012 m and turn-right at 940 m', () => {
    expect(movementAtControl([maneuver('keep-right', 940)], 1000, [1000])).toBe('straight');
    expect(movementAtControl([maneuver('keep-right', 1012)], 1000, [1000])).toBe('right');
    expect(movementAtControl([maneuver('turn-right', 940)], 1000, [1000])).toBe('right');
  });

  it('applies the tighter radius to keep-left as well', () => {
    expect(movementAtControl([maneuver('keep-left', 940)], 1000, [1000])).toBe('straight');
    expect(movementAtControl([maneuver('keep-left', 990)], 1000, [1000])).toBe('left');
  });
});

describe('C17 non-finite and non-positive lanes', () => {
  it('treats NaN, Infinity, negative, and zero lane counts as omitted', () => {
    const base = estimateSignal({
      kind: 'signal',
      lat: SF.lat,
      lng: SF.lng,
      movement: 'straight',
      regime: 'midday',
      features: { routeHighway: 'primary', crossHighway: 'secondary' },
    });
    const nonFinite = estimateSignal({
      kind: 'signal',
      lat: SF.lat,
      lng: SF.lng,
      movement: 'straight',
      regime: 'midday',
      features: { routeHighway: 'primary', crossHighway: 'secondary', routeLanes: Number.NaN, crossLanes: Number.POSITIVE_INFINITY },
    });
    const nonPositive = estimateSignal({
      kind: 'signal',
      lat: SF.lat,
      lng: SF.lng,
      movement: 'straight',
      regime: 'midday',
      features: { routeHighway: 'primary', crossHighway: 'secondary', routeLanes: -1, crossLanes: 0 },
    });
    expect(nonFinite).toEqual(base);
    expect(nonPositive).toEqual(base);
  });
});
