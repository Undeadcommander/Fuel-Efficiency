import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destination, withCumulativeDistance } from '../../src/shared/geo';
import type { LatLng, Maneuver, ManeuverType, RouteCandidate, TrafficControl, TrafficControlKind } from '../../src/shared/types';
import {
  applySignalEstimates,
  buildMapillaryBbox,
  buildMapillaryUrl,
  estimateSignal,
  isInNyc,
  localTimeAtLight,
  mapillaryCacheStats,
  MAPILLARY_NTOR_OBJECT_VALUES,
  matchNoTurnOnRedSign,
  MAPILLARY_CLUSTER_RADIUS_M,
  MAX_MAPILLARY_CALLS,
  movementAtControl,
  parseMapillarySigns,
  populateRightOnRed,
  resetMapillaryCache,
  type EstimateSignalInput,
  type LightOsmFeatures,
  type MapillaryFetcher,
  type MapillaryResponse,
  type TimeRegime,
  type TurnOnRedSource,
} from './signalEstimates';
import {
  addTrafficControls,
  controlOsmFeatures,
  controlTurnOnRedSources,
  matchControls,
  parseOverpassResponse,
  resetTrafficControlsState,
  type OverpassFetcher,
  type OverpassNode,
  type OverpassResponse,
  type OverpassWay,
} from './trafficControls';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORIGIN: LatLng = { lat: 37.4419, lng: -122.143 }; // Palo Alto (not NYC, Pacific time)
const SECRET = 'MLY|secret-test-token-1234567890';

/** A coordinate `distanceM` due north of ORIGIN, shifted `offsetRightM` to the east. */
function atRoute(distanceM: number, offsetRightM = 0): LatLng {
  const base = distanceM === 0 ? ORIGIN : destination(ORIGIN, 0, distanceM);
  return offsetRightM === 0 ? base : destination(base, offsetRightM > 0 ? 90 : 270, Math.abs(offsetRightM));
}

function maneuver(type: ManeuverType, distanceM: number): Maneuver {
  return { distanceM, type, instruction: type, likelyStop: false };
}

function makeRoute(coords: LatLng[], opts: { maneuvers?: Maneuver[]; departureTime?: string; travelTimeS?: number } = {}): RouteCandidate {
  const points = withCumulativeDistance(coords);
  const lengthM = points.at(-1)?.distanceM ?? 0;
  return {
    id: 'test-route',
    flavor: 'eco',
    label: 'Test route',
    points,
    lengthM,
    travelTimeS: opts.travelTimeS ?? Math.round(lengthM / 13.4),
    noTrafficTravelTimeS: Math.round(lengthM / 13.4),
    trafficDelayS: 0,
    departureTime: opts.departureTime ?? '2026-12-03T20:00:00Z',
    arrivalTime: '2026-12-03T20:30:00Z',
    traffic: [],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: 15.6 }],
    maneuvers: opts.maneuvers ?? [],
    roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'urban' }],
    dataSource: 'tomtom',
  };
}

function ctl(p: LatLng, distanceM: number, kind: TrafficControlKind = 'signal'): TrafficControl {
  return { lat: p.lat, lng: p.lng, distanceM, kind };
}

/** Straight route north from ORIGIN with one signal per `spacingM`, optionally a right turn at each. */
function routeWithLights(n: number, opts: { spacingM?: number; turn?: ManeuverType; kind?: TrafficControlKind; startM?: number } = {}) {
  const spacing = opts.spacingM ?? 150;
  const start = opts.startM ?? 200;
  const lengthM = start + spacing * n + 200;
  const controls = Array.from({ length: n }, (_, i) => ctl(atRoute(start + spacing * i), start + spacing * i, opts.kind ?? 'signal'));
  const maneuvers = opts.turn ? controls.map((c) => maneuver(opts.turn!, c.distanceM)) : [];
  const route = makeRoute([atRoute(0), atRoute(lengthM)], { maneuvers });
  route.trafficControls = controls;
  return { route, controls };
}

const MAJOR_THROUGH: LightOsmFeatures = { routeHighway: 'primary', crossHighway: 'residential' };
const MINOR_ONTO_MAJOR: LightOsmFeatures = { routeHighway: 'residential', crossHighway: 'primary' };

function est(over: Partial<EstimateSignalInput> = {}) {
  return estimateSignal({
    kind: 'signal',
    lat: ORIGIN.lat,
    lng: ORIGIN.lng,
    movement: 'straight',
    regime: 'midday',
    features: MAJOR_THROUGH,
    ...over,
  });
}

const feature = (id: string, c: LatLng, direction?: number, objectValue = 'regulatory--no-turn-on-red--g1') => ({
  id,
  object_value: objectValue,
  geometry: { type: 'Point', coordinates: [c.lng, c.lat] as [number, number] },
  ...(direction === undefined ? {} : { aligned_direction: direction }),
});

/** Mapillary fetcher that answers `data` and records every call. */
function recordingFetcher(data: MapillaryResponse['data'] = [], opts: { fail?: 'throw' | 'reject' } = {}) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetcher: MapillaryFetcher = async (url, headers) => {
    calls.push({ url, headers });
    if (opts.fail === 'throw') throw new Error('Mapillary HTTP 500');
    if (opts.fail === 'reject') return Promise.reject(new TypeError('fetch failed'));
    return { data };
  };
  return { fetcher, calls };
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function consoleSpies() {
  return (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
}
const loggedText = (spies: ReturnType<typeof consoleSpies>) =>
  spies.flatMap((s) => s.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))).join('\n');

beforeEach(() => {
  delete process.env.MAPILLARY_TOKEN;
  resetMapillaryCache();
  resetTrafficControlsState({ paceMs: 0 });
});
afterEach(() => {
  delete process.env.MAPILLARY_TOKEN;
  resetTrafficControlsState({ paceMs: 0 });
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Monotonic sanity of estimateSignal
// ---------------------------------------------------------------------------

describe('estimateSignal: monotonic sanity', () => {
  it('a minor street onto a major road stops more often and longer than the major through movement', () => {
    const major = est({ features: MAJOR_THROUGH });
    const minor = est({ features: MINOR_ONTO_MAJOR });
    expect(minor.redChance).toBeGreaterThan(major.redChance);
    expect(minor.waitS).toBeGreaterThan(major.waitS);
    expect(minor.basis).toContain('minor street onto a major road');
    expect(major.basis).toContain('major arterial through');
  });

  it.each<TimeRegime>(['am-peak', 'pm-peak', 'midday', 'evening', 'weekend', 'late-night'])(
    'minor onto major > major through in the %s regime',
    (regime) => {
      const major = est({ regime, features: MAJOR_THROUGH });
      const minor = est({ regime, features: MINOR_ONTO_MAJOR });
      expect(minor.redChance).toBeGreaterThan(major.redChance);
      expect(minor.waitS).toBeGreaterThan(major.waitS);
    },
  );

  it('a left turn stops more often and waits longer than going straight', () => {
    for (const features of [MAJOR_THROUGH, MINOR_ONTO_MAJOR, { routeHighway: 'secondary', crossHighway: 'secondary' }, {}]) {
      const straight = est({ movement: 'straight', features });
      const left = est({ movement: 'left', features });
      expect(left.redChance).toBeGreaterThan(straight.redChance);
      expect(left.waitS).toBeGreaterThan(straight.waitS);
    }
  });

  it('a right turn with turn-on-red allowed or unknown waits 6-10 s; prohibited gets the full red wait', () => {
    const unknown = est({ movement: 'right' });
    const allowed = est({ movement: 'right', turnOnRed: 'allowed' });
    const prohibited = est({ movement: 'right', turnOnRed: 'prohibited' });
    for (const e of [unknown, allowed]) {
      expect(e.waitS).toBeGreaterThanOrEqual(6);
      expect(e.waitS).toBeLessThanOrEqual(10);
    }
    expect(prohibited.waitS).toBeGreaterThan(10);
    expect(prohibited.waitS).toBeGreaterThan(allowed.waitS);
    // The full wait equals what a straight-through car at the same light would get.
    expect(prohibited.waitS).toBe(est({ movement: 'straight' }).waitS);
    expect(allowed.basis).toContain('right turn on red');
    expect(prohibited.basis).toContain('no turn on red');
  });

  it('the right-on-red wait stays 6-10 s in every regime and crossing class', () => {
    const regimes: TimeRegime[] = ['am-peak', 'pm-peak', 'midday', 'evening', 'weekend', 'late-night'];
    for (const regime of regimes) {
      for (const features of [MAJOR_THROUGH, MINOR_ONTO_MAJOR, {}]) {
        const e = est({ movement: 'right', regime, features });
        expect(e.waitS).toBeGreaterThanOrEqual(6);
        expect(e.waitS).toBeLessThanOrEqual(10);
      }
    }
  });

  it('late night is easier than the PM peak for a major through movement', () => {
    const night = est({ regime: 'late-night' });
    const peak = est({ regime: 'pm-peak' });
    expect(night.redChance).toBeLessThan(peak.redChance);
    expect(night.waitS).toBeLessThan(peak.waitS);
    expect(night.basis).toContain('late night');
    expect(peak.basis).toContain('PM peak');
  });

  it('resolves the regime from `date` when none is supplied (01:00 vs 17:30 local weekday)', () => {
    // 2026-12-03 is a Thursday; Palo Alto is UTC-8 in December.
    const night = est({ regime: undefined, date: new Date('2026-12-03T09:00:00Z') }); // 01:00 PST
    const peak = est({ regime: undefined, date: new Date('2026-12-04T01:30:00Z') }); // 17:30 PST
    expect(night.redChance).toBeLessThan(peak.redChance);
    expect(night.waitS).toBeLessThan(peak.waitS);
  });

  it('a coordinated corridor (neighbours 150-800 m apart) is greener than an isolated signal', () => {
    const isolated = est();
    const interior = est({ prevSignalGapM: 400, nextSignalGapM: 400 });
    const edge = est({ prevSignalGapM: 400 });
    expect(interior.redChance).toBeLessThan(isolated.redChance);
    expect(edge.redChance).toBeLessThan(isolated.redChance);
    expect(interior.redChance).toBeLessThanOrEqual(edge.redChance);
    expect(interior.basis).toContain('coordinated corridor');
    expect(isolated.basis).not.toContain('coordinated corridor');
  });

  it('neighbours outside 150-800 m, and turning movements, do not count as a corridor', () => {
    const isolated = est();
    expect(est({ prevSignalGapM: 100, nextSignalGapM: 100 }).redChance).toBe(isolated.redChance);
    expect(est({ prevSignalGapM: 1500, nextSignalGapM: 1500 }).redChance).toBe(isolated.redChance);
    const left = est({ movement: 'left' });
    expect(est({ movement: 'left', prevSignalGapM: 400, nextSignalGapM: 400 }).redChance).toBe(left.redChance);
  });

  it('a 5-leg junction is worse than a 3-leg T-junction (stops more, waits longer)', () => {
    const t = est({ features: { ...MAJOR_THROUGH, legCount: 3 } });
    const fiveLeg = est({ features: { ...MAJOR_THROUGH, legCount: 5 } });
    expect(fiveLeg.redChance).toBeGreaterThan(t.redChance);
    expect(fiveLeg.waitS).toBeGreaterThan(t.waitS);
    expect(fiveLeg.basis).toContain('multi-leg junction');
    const four = est({ features: { ...MAJOR_THROUGH, legCount: 4 } });
    expect(t.redChance).toBeLessThanOrEqual(four.redChance);
    expect(four.redChance).toBeLessThanOrEqual(fiveLeg.redChance);
  });

  it('rush hour stretches the red wait relative to midday and off-peak', () => {
    const am = est({ regime: 'am-peak' });
    const pm = est({ regime: 'pm-peak' });
    const midday = est({ regime: 'midday' });
    const evening = est({ regime: 'evening' });
    expect(pm.waitS).toBeGreaterThan(midday.waitS);
    expect(am.waitS).toBeGreaterThan(midday.waitS);
    expect(evening.waitS).toBeLessThan(midday.waitS);
  });

  it('a dedicated left-turn lane lengthens the left-turn wait', () => {
    const withLane = est({ movement: 'left', features: { routeHighway: 'tertiary', crossHighway: 'tertiary', routeTurnLanes: 'left|through' } });
    const without = est({ movement: 'left', features: { routeHighway: 'tertiary', crossHighway: 'tertiary' } });
    expect(withLane.waitS).toBeGreaterThanOrEqual(without.waitS);
  });

  it('returns sane results with no OSM features at all', () => {
    const e = est({ features: undefined });
    expect(e.redChance).toBeGreaterThan(0);
    expect(e.redChance).toBeLessThan(1);
    expect(e.basis.length).toBeGreaterThanOrEqual(1);
    expect(e.basis.length).toBeLessThanOrEqual(3);
    expect(e.sources).toEqual(['osm']);
  });

  it('estimates are deterministic and rounded to 2 dp / whole seconds', () => {
    const a = est({ movement: 'left', regime: 'pm-peak', features: { ...MINOR_ONTO_MAJOR, legCount: 4 } });
    const b = est({ movement: 'left', regime: 'pm-peak', features: { ...MINOR_ONTO_MAJOR, legCount: 4 } });
    expect(a).toEqual(b);
    expect(Math.round(a.redChance * 100)).toBeCloseTo(a.redChance * 100, 6);
    expect(Number.isInteger(a.waitS)).toBe(true);
  });
});

describe('estimateSignal: pedestrian signals', () => {
  it.each<TimeRegime>(['am-peak', 'pm-peak', 'midday', 'evening', 'weekend', 'late-night'])(
    'a mid-block crosswalk is a low-chance, short-wait stop (%s)',
    (regime) => {
      for (const features of [MAJOR_THROUGH, MINOR_ONTO_MAJOR, {}, undefined]) {
        const e = est({ kind: 'pedestrian-signal', regime, features });
        expect(e.redChance).toBeGreaterThanOrEqual(0.05);
        expect(e.redChance).toBeLessThanOrEqual(0.25);
        expect(e.waitS).toBeGreaterThanOrEqual(10);
        expect(e.waitS).toBeLessThanOrEqual(20);
        expect(e.basis).toContain('mid-block crosswalk');
        expect(e.sources).toEqual(['osm']);
      }
    },
  );

  it('pedestrian signals are far less likely to stop you than an intersection signal on the same road', () => {
    const ped = est({ kind: 'pedestrian-signal' });
    const sig = est({ features: MINOR_ONTO_MAJOR });
    expect(ped.redChance).toBeLessThan(sig.redChance);
    expect(ped.waitS).toBeLessThanOrEqual(sig.waitS);
  });

  it('ignores turn-on-red for a pedestrian signal and never claims a right-on-red source', () => {
    const e = est({ kind: 'pedestrian-signal', movement: 'right', turnOnRed: 'prohibited', turnOnRedSource: 'city-rule' });
    expect(e.sources).toEqual(['osm']);
    expect(e.basis.join(' ')).not.toMatch(/turn on red/);
  });
});

describe('estimateSignal: clamps and sources', () => {
  it('stays within redChance [0.05, 0.9] and waitS [5, 120] for extreme or hostile inputs', () => {
    const regimes: TimeRegime[] = ['am-peak', 'pm-peak', 'midday', 'evening', 'weekend', 'late-night'];
    const highways = [undefined, 'motorway', 'trunk_link', 'primary', 'secondary', 'residential', 'living_street', 'service', 'track', 'bogus'];
    const laneCounts = [undefined, 0, 1, 2, 12, 1000, -3, Number.NaN, Number.POSITIVE_INFINITY];
    const legs = [undefined, 0, 1, 3, 5, 99];
    const gaps = [undefined, 0, -50, 149, 150, 400, 800, 801, 1e9];
    let checked = 0;
    for (const kind of ['signal', 'pedestrian-signal'] as const) {
      for (const movement of ['straight', 'left', 'right'] as const) {
        for (const regime of regimes) {
          for (const routeHighway of highways) {
            for (const crossHighway of [undefined, 'primary', 'residential']) {
              for (const lanes of laneCounts) {
                for (const legCount of legs) {
                  for (const gap of gaps) {
                    const e = estimateSignal({
                      kind,
                      lat: 40,
                      lng: -100,
                      movement,
                      regime,
                      prevSignalGapM: gap,
                      nextSignalGapM: gap,
                      turnOnRed: movement === 'right' ? 'prohibited' : undefined,
                      features: { routeHighway, crossHighway, routeLanes: lanes, crossLanes: lanes, legCount, routeTurnLanes: 'left|through' },
                    });
                    checked++;
                    if (
                      !Number.isFinite(e.redChance) ||
                      !Number.isFinite(e.waitS) ||
                      e.redChance < 0.05 ||
                      e.redChance > 0.9 ||
                      e.waitS < 5 ||
                      e.waitS > 120 ||
                      e.basis.length < 1 ||
                      e.basis.length > 3
                    ) {
                      throw new Error(`out of range: ${JSON.stringify({ kind, movement, regime, routeHighway, crossHighway, lanes, legCount, gap, e })}`);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(500_000);
  });

  it('puts the best case on the redChance floor and the worst case below the ceiling', () => {
    const best = est({ regime: 'late-night', prevSignalGapM: 300, nextSignalGapM: 300, features: { routeHighway: 'motorway_link', crossHighway: 'service', routeLanes: 8 } });
    expect(best.redChance).toBeGreaterThanOrEqual(0.05);
    const worst = est({ regime: 'pm-peak', movement: 'left', features: { routeHighway: 'service', crossHighway: 'motorway', crossLanes: 10, legCount: 6, routeTurnLanes: 'left' } });
    expect(worst.redChance).toBeLessThanOrEqual(0.9);
    expect(worst.waitS).toBeLessThanOrEqual(120);
    expect(worst.redChance).toBeGreaterThan(best.redChance);
  });

  it('lists sources: osm always, plus the right-on-red provenance when given', () => {
    expect(est().sources).toEqual(['osm']);
    expect(est({ movement: 'right', turnOnRed: 'prohibited', turnOnRedSource: 'city-rule' }).sources).toEqual(['osm', 'city-rule']);
    expect(est({ movement: 'right', turnOnRed: 'allowed', turnOnRedSource: 'mapillary' }).sources).toEqual(['osm', 'mapillary']);
    // The provenance only applies to right turns: a straight light never shows the NYC / Mapillary source.
    expect(est({ turnOnRedSource: 'mapillary' }).sources).toEqual(['osm']);
    expect(est({ movement: 'left', turnOnRed: 'prohibited', turnOnRedSource: 'city-rule' }).sources).toEqual(['osm']);
  });
});

// ---------------------------------------------------------------------------
// localTimeAtLight / movementAtControl
// ---------------------------------------------------------------------------

describe('localTimeAtLight', () => {
  const pacific = ORIGIN;
  const newYork = { lat: 40.758, lng: -73.9855 };

  it.each<[string, string, TimeRegime]>([
    ['01:00 PST Thu', '2026-12-03T09:00:00Z', 'late-night'],
    ['08:00 PST Thu', '2026-12-03T16:00:00Z', 'am-peak'],
    ['12:00 PST Thu', '2026-12-03T20:00:00Z', 'midday'],
    ['17:30 PST Thu', '2026-12-04T01:30:00Z', 'pm-peak'],
    ['20:00 PST Thu', '2026-12-04T04:00:00Z', 'evening'],
    ['12:00 PST Sat', '2026-12-05T20:00:00Z', 'weekend'],
    ['12:00 PST Sun', '2026-12-06T20:00:00Z', 'weekend'],
    ['23:30 PST Fri', '2026-12-05T07:30:00Z', 'late-night'],
  ])('classifies %s as %s in Palo Alto', (_label, iso, regime) => {
    expect(localTimeAtLight(new Date(iso), pacific).regime).toBe(regime);
  });

  it('uses the light’s own time zone', () => {
    const t = localTimeAtLight(new Date('2026-12-03T17:30:00Z'), newYork); // 12:30 EST Thursday
    expect(t.timeZone).toBe('America/New_York');
    expect(t.regime).toBe('midday');
    expect(t.hour).toBeCloseTo(12.5, 5);
    expect(t.weekday).toBe(4);
    expect(localTimeAtLight(new Date('2026-12-03T17:30:00Z'), pacific).regime).toBe('midday'); // 09:30 PST
  });

  it('localTime for the same instant differs by zone (08:30 PST vs 11:30 EST)', () => {
    const at = new Date('2026-12-03T16:30:00Z');
    expect(localTimeAtLight(at, pacific).regime).toBe('am-peak');
    expect(localTimeAtLight(at, newYork).regime).toBe('midday');
  });
});

describe('movementAtControl', () => {
  const ms = [maneuver('depart', 0), maneuver('turn-left', 500), maneuver('turn-right', 900), maneuver('sharp-right', 1200), maneuver('uturn', 1500), maneuver('arrive', 2000)];

  it('reads the closest turn within ~90 m of the light', () => {
    expect(movementAtControl(ms, 520)).toBe('left');
    expect(movementAtControl(ms, 890)).toBe('right');
    expect(movementAtControl(ms, 1190)).toBe('right');
    expect(movementAtControl(ms, 1510)).toBe('left');
  });

  it('is straight when no turn is nearby, and ignores depart/arrive/waypoint', () => {
    expect(movementAtControl(ms, 200)).toBe('straight');
    expect(movementAtControl(ms, 5)).toBe('straight');
    expect(movementAtControl(ms, 1990)).toBe('straight');
    expect(movementAtControl([maneuver('waypoint', 100)], 100)).toBe('straight');
    expect(movementAtControl([], 100)).toBe('straight');
    expect(movementAtControl([maneuver('merge', 100), maneuver('roundabout', 100)], 100)).toBe('straight');
  });

  it('binds a turn maneuver only to its nearest signal on short city blocks (does not bleed 70-80 m onto the previous block)', () => {
    const turnAt575 = [maneuver('turn-right', 575)];
    const signalDistances = [497, 577]; // Manhattan-style 80 m block spacing
    expect(movementAtControl(turnAt575, 497, signalDistances)).toBe('straight');
    expect(movementAtControl(turnAt575, 577, signalDistances)).toBe('right');
    // When there is only one signal within 90 m (offset TomTom maneuver), it still binds.
    expect(movementAtControl(turnAt575, 520, [520])).toBe('right');
  });
});

// ---------------------------------------------------------------------------
// applySignalEstimates
// ---------------------------------------------------------------------------

describe('applySignalEstimates', () => {
  it('puts `estimate` on signals and pedestrian signals only, never on stop signs, yields or all-way stops', () => {
    const route = makeRoute([atRoute(0), atRoute(2000)]);
    route.trafficControls = [
      ctl(atRoute(200), 200, 'signal'),
      ctl(atRoute(400), 400, 'stop-sign'),
      ctl(atRoute(600), 600, 'pedestrian-signal'),
      ctl(atRoute(800), 800, 'yield'),
      ctl(atRoute(1000), 1000, 'all-way-stop'),
    ];
    applySignalEstimates(route);
    const [sig, stop, ped, yld, allWay] = route.trafficControls;
    expect(sig.estimate).toMatchObject({ redChance: expect.any(Number), waitS: expect.any(Number), basis: expect.any(Array), sources: expect.arrayContaining(['osm']) });
    expect(ped.estimate).toBeDefined();
    expect(stop.estimate).toBeUndefined();
    expect(yld.estimate).toBeUndefined();
    expect(allWay.estimate).toBeUndefined();
    expect('estimate' in stop).toBe(false);
  });

  it('does not throw on non-finite lengthM / travelTimeS / control distances; estimates what it can', () => {
    const route = makeRoute([atRoute(0), atRoute(2000)]);
    (route as { lengthM: number }).lengthM = Number.NaN;
    (route as { travelTimeS: number }).travelTimeS = Number.POSITIVE_INFINITY;
    route.trafficControls = [ctl(atRoute(500), 500), ctl(atRoute(800), Number.NaN), ctl(atRoute(1000), 1000)];
    expect(() => applySignalEstimates(route, { now: new Date('2026-12-03T20:00:00Z') })).not.toThrow();
    const [a, bad, c] = route.trafficControls;
    expect(a.estimate).toBeDefined();
    expect(c.estimate).toBeDefined();
    expect(bad.estimate).toBeUndefined(); // that one light is skipped
  });

  it('is a no-op for a route without (or with empty) traffic controls', () => {
    const none = makeRoute([atRoute(0), atRoute(500)]);
    expect(() => applySignalEstimates(none)).not.toThrow();
    expect(none.trafficControls).toBeUndefined();
    const empty = makeRoute([atRoute(0), atRoute(500)]);
    empty.trafficControls = [];
    applySignalEstimates(empty);
    expect(empty.trafficControls).toEqual([]);
  });

  it('applies the per-light OSM features and the car’s movement (minor-onto-major, left turn)', () => {
    const route = makeRoute([atRoute(0), atRoute(3000)], { maneuvers: [maneuver('turn-left', 1500)] });
    route.trafficControls = [ctl(atRoute(500), 500), ctl(atRoute(1000), 1000), ctl(atRoute(1500), 1500)];
    const [major, minor, left] = route.trafficControls;
    const features = new Map<TrafficControl, LightOsmFeatures>([
      [major, MAJOR_THROUGH],
      [minor, MINOR_ONTO_MAJOR],
      [left, MAJOR_THROUGH],
    ]);
    applySignalEstimates(route, { featuresByControl: features, now: new Date('2026-12-03T20:00:00Z') });
    expect(minor.estimate!.redChance).toBeGreaterThan(major.estimate!.redChance);
    expect(left.estimate!.redChance).toBeGreaterThan(major.estimate!.redChance);
    expect(left.estimate!.basis.join(' ')).toMatch(/left turn/);
  });

  it('works with a WeakMap of features, as the route layer provides', () => {
    const route = makeRoute([atRoute(0), atRoute(1000)]);
    route.trafficControls = [ctl(atRoute(500), 500)];
    const wm = new WeakMap<TrafficControl, LightOsmFeatures>([[route.trafficControls[0], MINOR_ONTO_MAJOR]]);
    applySignalEstimates(route, { featuresByControl: wm, now: new Date('2026-12-03T20:00:00Z') });
    expect(route.trafficControls[0].estimate!.basis).toContain('minor street onto a major road');
  });

  it('uses the light’s local departure time: late night is easier than the PM peak', () => {
    const run = (departAt: string) => {
      const route = makeRoute([atRoute(0), atRoute(2000)]);
      route.trafficControls = [ctl(atRoute(1000), 1000)];
      applySignalEstimates(route, { departAt, featuresByControl: new Map([[route.trafficControls[0], MAJOR_THROUGH]]) });
      return route.trafficControls[0].estimate!;
    };
    const night = run('2026-12-03T09:00:00Z'); // 01:00 PST Thursday
    const peak = run('2026-12-04T01:30:00Z'); // 17:30 PST Thursday
    expect(night.redChance).toBeLessThan(peak.redChance);
    expect(night.waitS).toBeLessThan(peak.waitS);
  });

  it('advances the clock along the route (the light is met later than departure)', () => {
    // Depart 16:50 PST (midday->pm-peak at 16:00? no: 16:50 is already pm-peak); depart 06:50 PST, 30 min trip: arrives 07:20 (am-peak).
    const route = makeRoute([atRoute(0), atRoute(5000)], { travelTimeS: 1800 });
    route.trafficControls = [ctl(atRoute(4500), 4500)];
    applySignalEstimates(route, { departAt: '2026-12-03T14:50:00Z', featuresByControl: new Map([[route.trafficControls[0], MAJOR_THROUGH]]) });
    expect(route.trafficControls[0].estimate!.basis).toContain('AM peak');
  });

  it('falls back to route.departureTime / now for an invalid departAt and never throws', () => {
    const route = makeRoute([atRoute(0), atRoute(1000)]);
    route.trafficControls = [ctl(atRoute(500), 500)];
    expect(() => applySignalEstimates(route, { departAt: 'not-a-date' })).not.toThrow();
    expect(route.trafficControls[0].estimate).toBeDefined();
    const bad = makeRoute([atRoute(0), atRoute(1000)], { departureTime: 'garbage' });
    bad.trafficControls = [ctl(atRoute(500), 500)];
    expect(() => applySignalEstimates(bad)).not.toThrow();
    expect(bad.trafficControls[0].estimate).toBeDefined();
  });

  it('infers coordinated corridors from the spacing of neighbouring signals (pedestrian signals do not count)', () => {
    const run = (spacing: number) => {
      const { route, controls } = routeWithLights(3, { spacingM: spacing });
      const features = new Map(controls.map((c) => [c, MAJOR_THROUGH] as const));
      applySignalEstimates(route, { featuresByControl: features, now: new Date('2026-12-03T20:00:00Z') });
      return controls[1].estimate!; // interior light
    };
    const corridor = run(400);
    const isolated = run(2500);
    expect(corridor.redChance).toBeLessThan(isolated.redChance);
    expect(corridor.basis).toContain('coordinated corridor');

    const { route, controls } = routeWithLights(3, { spacingM: 400 });
    controls[0].kind = 'pedestrian-signal';
    controls[2].kind = 'pedestrian-signal';
    applySignalEstimates(route, { featuresByControl: new Map(controls.map((c) => [c, MAJOR_THROUGH] as const)), now: new Date('2026-12-03T20:00:00Z') });
    expect(controls[1].estimate!.basis).not.toContain('coordinated corridor');
  });

  it('distinguishes 5-leg from 3-leg junctions through the feature map', () => {
    const route = makeRoute([atRoute(0), atRoute(2000)]);
    route.trafficControls = [ctl(atRoute(500), 500), ctl(atRoute(1500), 1500)];
    const [t, five] = route.trafficControls;
    applySignalEstimates(route, {
      now: new Date('2026-12-03T20:00:00Z'),
      featuresByControl: new Map<TrafficControl, LightOsmFeatures>([
        [t, { ...MAJOR_THROUGH, legCount: 3 }],
        [five, { ...MAJOR_THROUGH, legCount: 5 }],
      ]),
    });
    expect(five.estimate!.redChance).toBeGreaterThan(t.estimate!.redChance);
    expect(five.estimate!.waitS).toBeGreaterThan(t.estimate!.waitS);
  });

  it('a right-turn light with turnOnRed allowed waits 6-10 s while prohibited gets the full wait', () => {
    const route = makeRoute([atRoute(0), atRoute(2000)], { maneuvers: [maneuver('turn-right', 500), maneuver('turn-right', 1500)] });
    route.trafficControls = [ctl(atRoute(500), 500), ctl(atRoute(1500), 1500)];
    const [allowed, prohibited] = route.trafficControls;
    allowed.turnOnRed = 'allowed';
    prohibited.turnOnRed = 'prohibited';
    const features = new Map<TrafficControl, LightOsmFeatures>([[allowed, MAJOR_THROUGH], [prohibited, MAJOR_THROUGH]]);
    applySignalEstimates(route, { featuresByControl: features, now: new Date('2026-12-03T20:00:00Z') });
    expect(allowed.estimate!.waitS).toBeGreaterThanOrEqual(6);
    expect(allowed.estimate!.waitS).toBeLessThanOrEqual(10);
    expect(prohibited.estimate!.waitS).toBeGreaterThan(10);
  });

  it('reads the right-on-red provenance map into `sources`', () => {
    const route = makeRoute([atRoute(0), atRoute(1000)], { maneuvers: [maneuver('turn-right', 500)] });
    route.trafficControls = [ctl(atRoute(500), 500)];
    const [c] = route.trafficControls;
    c.turnOnRed = 'allowed';
    const sources = new Map<TrafficControl, TurnOnRedSource>([[c, 'mapillary']]);
    applySignalEstimates(route, { turnOnRedSourceByControl: sources });
    expect(c.estimate!.sources).toEqual(['osm', 'mapillary']);
  });
});

// ---------------------------------------------------------------------------
// NYC five-borough rule
// ---------------------------------------------------------------------------

const IN_NYC: Array<[string, LatLng]> = [
  ['Manhattan (Times Square)', { lat: 40.758, lng: -73.9855 }],
  ['Manhattan (Wall St)', { lat: 40.7069, lng: -74.0089 }],
  ['Manhattan (Washington Heights)', { lat: 40.8417, lng: -73.9394 }],
  ['Brooklyn (Prospect Park)', { lat: 40.6602, lng: -73.969 }],
  ['Brooklyn (Williamsburg)', { lat: 40.7081, lng: -73.9571 }],
  ['Queens (Flushing)', { lat: 40.7675, lng: -73.833 }],
  ['Queens (Jamaica)', { lat: 40.7028, lng: -73.7890 }],
  ['Bronx (Yankee Stadium)', { lat: 40.8296, lng: -73.9262 }],
  ['Bronx (Fordham)', { lat: 40.8614, lng: -73.8903 }],
  ['Staten Island (St. George)', { lat: 40.6437, lng: -74.0736 }],
  ['Staten Island (Great Kills)', { lat: 40.5546, lng: -74.1494 }],
];
const OUTSIDE_NYC: Array<[string, LatLng]> = [
  ['Jersey City NJ', { lat: 40.7178, lng: -74.0431 }],
  ['Hoboken NJ', { lat: 40.744, lng: -74.0324 }],
  ['Newark NJ', { lat: 40.7357, lng: -74.1724 }],
  ['Yonkers NY', { lat: 40.9312, lng: -73.8987 }],
  ['Nassau County NY (Hempstead)', { lat: 40.7062, lng: -73.6187 }],
  ['Nassau County NY (Mineola)', { lat: 40.7493, lng: -73.6407 }],
  ['Westchester (White Plains)', { lat: 41.034, lng: -73.7629 }],
  ['Palo Alto CA', ORIGIN],
];

describe('isInNyc', () => {
  it.each(IN_NYC)('%s is in NYC', (_n, p) => {
    expect(isInNyc(p)).toBe(true);
  });
  it.each(OUTSIDE_NYC)('%s is not in NYC', (_n, p) => {
    expect(isInNyc(p)).toBe(false);
  });
});

describe('NYC turn-on-red ban (populateRightOnRed / applySignalEstimates)', () => {
  it.each(IN_NYC)('populateRightOnRed marks a signal in %s as prohibited by city rule (no Mapillary needed)', async (_n, p) => {
    const route = makeRoute([p, atRoute(1000)], { maneuvers: [maneuver('turn-right', 100)] });
    route.trafficControls = [{ ...p, distanceM: 100, kind: 'signal' }];
    const sources = new Map<TrafficControl, TurnOnRedSource>();
    await populateRightOnRed([route], { turnOnRedSourceByControl: sources });
    expect(route.trafficControls[0].turnOnRed).toBe('prohibited');
    expect(sources.get(route.trafficControls[0])).toBe('city-rule');
  });

  it.each(IN_NYC)('populateRightOnRed gives a straight-through light in %s no city-rule source', async (_n, p) => {
    const route = makeRoute([p, atRoute(1000)]);
    route.trafficControls = [{ ...p, distanceM: 100, kind: 'signal' }];
    const sources = new Map<TrafficControl, TurnOnRedSource>();
    await populateRightOnRed([route], { turnOnRedSourceByControl: sources });
    expect(route.trafficControls[0].turnOnRed).toBe('prohibited');
    expect(sources.size).toBe(0);
  });

  it.each(OUTSIDE_NYC)('populateRightOnRed leaves a signal in %s unset', async (_n, p) => {
    const route = makeRoute([p, atRoute(1000)]);
    route.trafficControls = [{ ...p, distanceM: 100, kind: 'signal' }];
    const sources = new Map<TrafficControl, TurnOnRedSource>();
    await populateRightOnRed([route], { turnOnRedSourceByControl: sources });
    expect(route.trafficControls[0].turnOnRed).toBeUndefined();
    expect(sources.size).toBe(0);
  });

  it.each(IN_NYC)('applySignalEstimates alone prohibits turn-on-red in %s with a city-rule source', (_n, p) => {
    const route = makeRoute([p, atRoute(1000)], { maneuvers: [maneuver('turn-right', 100)] });
    route.trafficControls = [{ ...p, distanceM: 100, kind: 'signal' }];
    applySignalEstimates(route);
    const c = route.trafficControls[0];
    expect(c.turnOnRed).toBe('prohibited');
    expect(c.estimate!.sources).toContain('city-rule');
    expect(c.estimate!.basis).toContain('no turn on red');
  });

  it.each(OUTSIDE_NYC)('applySignalEstimates does not apply the city rule in %s', (_n, p) => {
    const route = makeRoute([p, atRoute(1000)], { maneuvers: [maneuver('turn-right', 100)] });
    route.trafficControls = [{ ...p, distanceM: 100, kind: 'signal' }];
    applySignalEstimates(route);
    const c = route.trafficControls[0];
    expect(c.turnOnRed).toBeUndefined();
    expect(c.estimate!.sources).not.toContain('city-rule');
    expect(c.estimate!.basis).not.toContain('no turn on red');
  });

  it('applies to straight and left lights too, and gives right turns the full red wait', () => {
    const p = IN_NYC[0][1];
    const route = makeRoute([p, atRoute(1000)], { maneuvers: [maneuver('turn-right', 500)] });
    route.trafficControls = [{ ...p, distanceM: 100, kind: 'signal' }, { ...p, lat: p.lat + 0.001, distanceM: 500, kind: 'signal' }];
    applySignalEstimates(route);
    const [straight, right] = route.trafficControls;
    expect(straight.turnOnRed).toBe('prohibited');
    expect(right.turnOnRed).toBe('prohibited');
    expect(right.estimate!.waitS).toBeGreaterThan(10);
  });

  it('does not set turnOnRed on pedestrian signals or stop signs in NYC', async () => {
    const p = IN_NYC[0][1];
    const route = makeRoute([p, atRoute(1000)]);
    route.trafficControls = [
      { ...p, distanceM: 100, kind: 'pedestrian-signal' },
      { ...p, distanceM: 200, kind: 'stop-sign' },
    ];
    await populateRightOnRed([route]);
    applySignalEstimates(route);
    expect(route.trafficControls.every((c) => c.turnOnRed === undefined)).toBe(true);
  });

  it('keeps an explicit Mapillary "allowed" in NYC untouched in applySignalEstimates but populate overrides to prohibited', async () => {
    const p = IN_NYC[0][1];
    const route = makeRoute([p, atRoute(1000)]);
    route.trafficControls = [{ ...p, distanceM: 100, kind: 'signal', turnOnRed: 'allowed' }];
    await populateRightOnRed([route]);
    expect(route.trafficControls[0].turnOnRed).toBe('prohibited');
  });

  it('NYC lights never trigger Mapillary calls', async () => {
    const p = IN_NYC[0][1];
    const route = makeRoute([p, atRoute(1000)], { maneuvers: [maneuver('turn-right', 100)] });
    route.trafficControls = [{ ...p, distanceM: 100, kind: 'signal' }];
    const { fetcher, calls } = recordingFetcher();
    await populateRightOnRed([route], { fetcher });
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Mapillary primitives
// ---------------------------------------------------------------------------

describe('Mapillary request building & parsing', () => {
  it('builds a small bbox around the light (lng,lat,lng,lat) and asks for no-turn-on-red values only', () => {
    const [w, s, e, n] = buildMapillaryBbox(ORIGIN).split(',').map(Number);
    expect(w).toBeLessThan(ORIGIN.lng);
    expect(e).toBeGreaterThan(ORIGIN.lng);
    expect(s).toBeLessThan(ORIGIN.lat);
    expect(n).toBeGreaterThan(ORIGIN.lat);
    expect(n - s).toBeLessThan(0.003); // ~120 m
    const url = new URL(buildMapillaryUrl(ORIGIN));
    expect(url.origin + url.pathname).toBe('https://graph.mapillary.com/map_features');
    expect(url.searchParams.get('object_values')!.split(',')).toEqual([...MAPILLARY_NTOR_OBJECT_VALUES]);
    expect(url.searchParams.get('fields')).toContain('aligned_direction');
    expect([...url.searchParams.keys()]).not.toContain('access_token');
  });

  it('parseMapillarySigns keeps valid no-turn-on-red features and drops everything else', () => {
    const signs = parseMapillarySigns({
      data: [
        feature('1', ORIGIN, 190),
        feature('2', ORIGIN, undefined, 'regulatory--no-right-turn-on-red--g1'),
        feature('3', ORIGIN, 10, 'regulatory--stop--g1'), // wrong sign
        { id: '4', object_value: 'regulatory--no-turn-on-red--g1', geometry: { type: 'Point', coordinates: ['x', 1] } },
        { id: '5', object_value: 'regulatory--no-turn-on-red--g1' },
        { id: '6', object_value: 'regulatory--no-turn-on-red--g1', geometry: { type: 'Point', coordinates: [500, 95] } },
        null,
        'junk',
        feature('7', ORIGIN, -90),
        feature('8', ORIGIN, 725),
      ],
    });
    expect(signs.map((s) => s.objectValue)).toEqual([
      'regulatory--no-turn-on-red--g1',
      'regulatory--no-right-turn-on-red--g1',
      'regulatory--no-turn-on-red--g1',
      'regulatory--no-turn-on-red--g1',
    ]);
    expect(signs[0]).toMatchObject({ lat: ORIGIN.lat, lng: ORIGIN.lng, alignedDirection: 190 });
    expect(signs[1].alignedDirection).toBeUndefined();
    expect(signs[2].alignedDirection).toBe(270); // normalised
    expect(signs[3].alignedDirection).toBe(5);
  });

  it('parseMapillarySigns tolerates garbage bodies', () => {
    for (const body of [undefined, null, 'x', 42, {}, { data: 'nope' }, { data: null }]) {
      expect(parseMapillarySigns(body)).toEqual([]);
    }
  });

  it('matchNoTurnOnRedSign: needs a sign facing the approach; no direction or no approach bearing decides nothing', () => {
    const light = atRoute(500);
    const near = atRoute(500, 8);
    const far = atRoute(500, 60);
    const sign = (p: LatLng, dir?: number) => ({ lat: p.lat, lng: p.lng, alignedDirection: dir, objectValue: 'regulatory--no-turn-on-red--g1' });
    expect(matchNoTurnOnRedSign([sign(near, 180)], light, 0)).toBe(true); // faces the car coming north
    expect(matchNoTurnOnRedSign([sign(near, 220)], light, 0)).toBe(true); // within 45 deg
    expect(matchNoTurnOnRedSign([sign(near, 230)], light, 0)).toBe(false); // more than 45 deg off
    expect(matchNoTurnOnRedSign([sign(near, 0)], light, 0)).toBe(false); // faces the same way the car drives
    expect(matchNoTurnOnRedSign([sign(near, 90)], light, 0)).toBe(false); // cross street
    expect(matchNoTurnOnRedSign([sign(near, 270)], light, 0)).toBe(false);
    expect(matchNoTurnOnRedSign([sign(near)], light, 0)).toBe(false); // no direction: undecided
    expect(matchNoTurnOnRedSign([sign(near, 180)], light, undefined)).toBe(false); // no approach bearing: undecided
    expect(matchNoTurnOnRedSign([sign(far)], light, 0)).toBe(false); // farther than ~40 m
    expect(matchNoTurnOnRedSign([], light, 0)).toBe(false);
    expect(matchNoTurnOnRedSign([sign(far), sign(near, 180)], light, 0)).toBe(true);
  });

  it('matchNoTurnOnRedSign ignores a correctly-facing sign on the far side of a wide boulevard', () => {
    const light = atRoute(500);
    const farLeft = atRoute(500, -25);
    expect(matchNoTurnOnRedSign([{ lat: farLeft.lat, lng: farLeft.lng, alignedDirection: 180, objectValue: 'x' }], light, 0)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// populateRightOnRed + Mapillary
// ---------------------------------------------------------------------------

describe('populateRightOnRed with Mapillary', () => {
  it('prohibits turn-on-red when a sign faces the approach (opposite the car’s heading)', async () => {
    const { route, controls } = routeWithLights(1, { turn: 'turn-right' });
    const { fetcher, calls } = recordingFetcher([feature('s1', atRoute(controls[0].distanceM, 8), 180)]);
    const sources = new Map<TrafficControl, TurnOnRedSource>();
    await populateRightOnRed([route], { fetcher, turnOnRedSourceByControl: sources });
    expect(calls).toHaveLength(1);
    expect(controls[0].turnOnRed).toBe('prohibited');
    expect(sources.get(controls[0])).toBe('mapillary');
  });

  it('leaves the light undecided when the sign has no aligned_direction', async () => {
    const { route, controls } = routeWithLights(1, { turn: 'turn-right' });
    const { fetcher } = recordingFetcher([feature('s1', atRoute(controls[0].distanceM, 10))]);
    await populateRightOnRed([route], { fetcher });
    expect(controls[0].turnOnRed).toBeUndefined();
  });

  it.each([
    ['facing the same way as the car', 0],
    ['cross street (east)', 90],
    ['cross street (west)', 270],
  ])('ignores a sign %s', async (_label, dir) => {
    const { route, controls } = routeWithLights(1, { turn: 'turn-right' });
    const { fetcher, calls } = recordingFetcher([feature('s1', atRoute(controls[0].distanceM, 8), dir)]);
    const sources = new Map<TrafficControl, TurnOnRedSource>();
    await populateRightOnRed([route], { fetcher, turnOnRedSourceByControl: sources });
    expect(calls).toHaveLength(1);
    expect(controls[0].turnOnRed).toBeUndefined();
    expect(sources.has(controls[0])).toBe(false);
  });

  it('ignores a sign farther than 40 m from the light, and a non-NTOR sign', async () => {
    const { route, controls } = routeWithLights(1, { turn: 'turn-right' });
    const { fetcher } = recordingFetcher([
      feature('far', atRoute(controls[0].distanceM, 55)),
      feature('other', atRoute(controls[0].distanceM, 5), 180, 'regulatory--stop--g1'),
    ]);
    await populateRightOnRed([route], { fetcher });
    expect(controls[0].turnOnRed).toBeUndefined();
  });

  it('finding no sign is not evidence: the light stays undecided, without a mapillary source, labelled neutrally', async () => {
    const { route, controls } = routeWithLights(1, { turn: 'turn-right' });
    const { fetcher, calls } = recordingFetcher([]);
    const sources = new Map<TrafficControl, TurnOnRedSource>();
    await populateRightOnRed([route], { fetcher, turnOnRedSourceByControl: sources });
    expect(calls).toHaveLength(1);
    expect(controls[0].turnOnRed).toBeUndefined();
    expect(sources.has(controls[0])).toBe(false);
    applySignalEstimates(route, { turnOnRedSourceByControl: sources });
    expect(controls[0].estimate!.sources).toEqual(['osm']);
    expect(controls[0].estimate!.basis).toContain('right turn (on red if allowed)');
    expect(controls[0].estimate!.basis).not.toContain('right turn on red');
    expect(controls[0].estimate!.waitS).toBeGreaterThanOrEqual(6);
    expect(controls[0].estimate!.waitS).toBeLessThanOrEqual(10);
  });

  it('a Mapillary-prohibited right turn carries the full red wait and the mapillary source', async () => {
    const { route, controls } = routeWithLights(1, { turn: 'turn-right' });
    const { fetcher } = recordingFetcher([feature('s1', atRoute(controls[0].distanceM, 8), 180)]);
    const sources = new Map<TrafficControl, TurnOnRedSource>();
    await populateRightOnRed([route], { fetcher, turnOnRedSourceByControl: sources });
    applySignalEstimates(route, { turnOnRedSourceByControl: sources, featuresByControl: new Map([[controls[0], MAJOR_THROUGH]]) });
    expect(controls[0].estimate!.sources).toEqual(['osm', 'mapillary']);
    expect(controls[0].estimate!.basis).toContain('no turn on red');
    expect(controls[0].estimate!.waitS).toBeGreaterThan(10);
  });

  it('never queries Mapillary for straight or left lights, pedestrian signals or stop signs', async () => {
    const straight = routeWithLights(3);
    const left = routeWithLights(3, { turn: 'turn-left' });
    const ped = routeWithLights(3, { turn: 'turn-right', kind: 'pedestrian-signal' });
    const stops = routeWithLights(3, { turn: 'turn-right', kind: 'stop-sign' });
    const { fetcher, calls } = recordingFetcher([]);
    await populateRightOnRed([straight.route, left.route, ped.route, stops.route], { fetcher });
    expect(calls).toHaveLength(0);
    for (const c of [...straight.controls, ...left.controls, ...ped.controls, ...stops.controls]) expect(c.turnOnRed).toBeUndefined();
  });

  it('only the right-turn light of a mixed route is looked up', async () => {
    const route = makeRoute([atRoute(0), atRoute(2000)], { maneuvers: [maneuver('turn-right', 1000)] });
    route.trafficControls = [ctl(atRoute(400), 400), ctl(atRoute(1000), 1000), ctl(atRoute(1600), 1600)];
    const { fetcher, calls } = recordingFetcher([]);
    await populateRightOnRed([route], { fetcher });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).searchParams.get('bbox')).toBe(buildMapillaryBbox(route.trafficControls[1]));
    expect(route.trafficControls.map((c) => c.turnOnRed)).toEqual([undefined, undefined, undefined]);
  });

  it('does not call Mapillary when there is no MAPILLARY_TOKEN and no injected fetcher; turnOnRed stays undefined', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('no network');
    });
    const { route, controls } = routeWithLights(3, { turn: 'turn-right' });
    await populateRightOnRed([route]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(controls.every((c) => c.turnOnRed === undefined)).toBe(true);
    applySignalEstimates(route);
    expect(controls.every((c) => c.estimate && !c.estimate.sources!.includes('mapillary'))).toBe(true);
    expect(controls.every((c) => c.estimate!.waitS >= 6 && c.estimate!.waitS <= 10)).toBe(true); // unknown == turn on red OK
  });

  it('treats a blank/whitespace MAPILLARY_TOKEN as absent', async () => {
    process.env.MAPILLARY_TOKEN = '   ';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ data: [] }));
    const { route, controls } = routeWithLights(2, { turn: 'turn-right' });
    await populateRightOnRed([route]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(controls.every((c) => c.turnOnRed === undefined)).toBe(true);
  });

  it('caps Mapillary at MAX_MAPILLARY_CALLS (16) per request, spent on the lights nearest the start', async () => {
    expect(MAX_MAPILLARY_CALLS).toBe(16);
    // 450 m apart: too far to share a call, so every light costs one.
    const { route, controls } = routeWithLights(20, { turn: 'turn-right', spacingM: 450 });
    route.trafficControls = [...controls].reverse(); // input order must not matter
    const { fetcher, calls } = recordingFetcher([]);
    await populateRightOnRed([route], { fetcher });
    expect(calls.length).toBe(16);
    const bboxes = new Set(calls.map((c) => new URL(c.url).searchParams.get('bbox')));
    expect(controls.slice(0, 16).every((c) => bboxes.has(buildMapillaryBbox(c)))).toBe(true);
    expect(controls.every((c) => c.turnOnRed === undefined)).toBe(true); // nothing found = undecided
  });

  it('the budget is shared across alternative routes, best-ranked route first', async () => {
    const a = routeWithLights(10, { turn: 'turn-right', spacingM: 450 });
    const b = routeWithLights(10, { turn: 'turn-right', spacingM: 450, startM: 10_000 });
    const { fetcher, calls } = recordingFetcher([]);
    await populateRightOnRed([a.route, b.route], { fetcher });
    expect(calls.length).toBe(16);
    const bboxes = new Set(calls.map((c) => new URL(c.url).searchParams.get('bbox')));
    expect(a.controls.every((c) => bboxes.has(buildMapillaryBbox(c)))).toBe(true);
    expect(b.controls.slice(0, 6).every((c) => bboxes.has(buildMapillaryBbox(c)))).toBe(true);
  });

  it('deduplicates the same light shared by alternative routes (one call, both updated)', async () => {
    const a = routeWithLights(1, { turn: 'turn-right' });
    const b = routeWithLights(1, { turn: 'turn-right' });
    expect(a.controls[0]).not.toBe(b.controls[0]);
    const { fetcher, calls } = recordingFetcher([feature('s', atRoute(a.controls[0].distanceM, 8), 180)]);
    await populateRightOnRed([a.route, b.route], { fetcher });
    expect(calls).toHaveLength(1);
    expect(a.controls[0].turnOnRed).toBe('prohibited');
    expect(b.controls[0].turnOnRed).toBe('prohibited');
  });

  it('serves repeated requests for the same light from its short-lived in-memory cache', async () => {
    const first = routeWithLights(2, { turn: 'turn-right' });
    const { fetcher, calls } = recordingFetcher([feature('s', atRoute(first.controls[0].distanceM, 8), 180)]);
    await populateRightOnRed([first.route], { fetcher });
    expect(calls).toHaveLength(1); // 150 m apart: one shared call
    expect(mapillaryCacheStats().entries).toBe(2); // ...cached per light
    const again = routeWithLights(2, { turn: 'turn-right' });
    await populateRightOnRed([again.route], { fetcher });
    expect(calls).toHaveLength(1); // no new calls
    expect(again.controls[0].turnOnRed).toBe('prohibited');
    expect(again.controls[1].turnOnRed).toBeUndefined();
    resetMapillaryCache();
    expect(mapillaryCacheStats().entries).toBe(0);
  });

  it('cached lights do not use up the call budget', async () => {
    const warm = routeWithLights(10, { turn: 'turn-right', spacingM: 450 });
    const { fetcher, calls } = recordingFetcher([]);
    await populateRightOnRed([warm.route], { fetcher });
    expect(calls).toHaveLength(10);
    const more = routeWithLights(15, { turn: 'turn-right', spacingM: 450 });
    await populateRightOnRed([more.route], { fetcher });
    expect(calls.length).toBe(15); // 10 cached + 5 new (<= 10 budget)
    expect(more.controls.every((c) => c.turnOnRed === undefined)).toBe(true);
  });

  describe('clustering nearby right-turn lights (one call per cluster)', () => {
    it('lights 150 m apart pair up: 20 lights cost 10 calls, every light is still covered by its own bbox', async () => {
      const { route, controls } = routeWithLights(20, { turn: 'turn-right', spacingM: 150 });
      const { fetcher, calls } = recordingFetcher([]);
      await populateRightOnRed([route], { fetcher });
      expect(calls).toHaveLength(10); // was 16 (cap) with 4 lights left unchecked
      const boxes = calls.map((c) => new URL(c.url).searchParams.get('bbox')!.split(',').map(Number));
      for (const c of controls) {
        const own = buildMapillaryBbox(c).split(',').map(Number);
        expect(boxes.some(([w, s, e, n]) => w <= own[0] && s <= own[1] && e >= own[2] && n >= own[3])).toBe(true);
      }
      expect(mapillaryCacheStats().entries).toBe(20);
    });

    it('a sign near one light of a cluster decides only that light (and is cached only under it)', async () => {
      const { route, controls } = routeWithLights(2, { turn: 'turn-right', spacingM: 150 });
      const { fetcher, calls } = recordingFetcher([feature('s', atRoute(controls[1].distanceM, 8), 180)]);
      await populateRightOnRed([route], { fetcher });
      expect(calls).toHaveLength(1);
      expect(controls.map((c) => c.turnOnRed)).toEqual([undefined, 'prohibited']);
      // A later request for the first light alone is served from cache with no sign (not the neighbour's).
      const again = routeWithLights(1, { turn: 'turn-right' });
      await populateRightOnRed([again.route], { fetcher });
      expect(calls).toHaveLength(1);
      expect(again.controls[0].turnOnRed).toBeUndefined();
    });

    it('lights farther than MAPILLARY_CLUSTER_RADIUS_M from the seed get their own call', async () => {
      expect(MAPILLARY_CLUSTER_RADIUS_M).toBeGreaterThanOrEqual(200);
      expect(MAPILLARY_CLUSTER_RADIUS_M).toBeLessThanOrEqual(250);
      const { route } = routeWithLights(3, { turn: 'turn-right', spacingM: MAPILLARY_CLUSTER_RADIUS_M + 50 });
      const { fetcher, calls } = recordingFetcher([]);
      await populateRightOnRed([route], { fetcher });
      expect(calls).toHaveLength(3);
    });

    it('a possibly truncated multi-light answer caches nothing (a partial list is not the complete answer)', async () => {
      const { route, controls } = routeWithLights(2, { turn: 'turn-right', spacingM: 150 });
      const far = Array.from({ length: 100 }, (_, i) => feature(`f${i}`, atRoute(controls[1].distanceM + 30, 0), 0));
      const { fetcher, calls } = recordingFetcher(far);
      await populateRightOnRed([route], { fetcher });
      expect(mapillaryCacheStats().entries).toBe(0);
      // The next request asks again instead of trusting the cut-off answer.
      await populateRightOnRed([routeWithLights(2, { turn: 'turn-right', spacingM: 150 }).route], { fetcher });
      expect(calls).toHaveLength(2);
    });

    it('a final lookup joins clusters the early lookup has queued but not started (no duplicate calls)', async () => {
      const callBudget = { remaining: MAX_MAPILLARY_CALLS };
      const { route } = routeWithLights(12, { turn: 'turn-right', spacingM: 450 });
      const urls: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const fetcher: MapillaryFetcher = async (url) => {
        urls.push(url);
        await gate;
        return { data: [] };
      };
      const early = populateRightOnRed([route], { fetcher, callBudget });
      await Promise.resolve();
      expect(urls.length).toBeLessThan(12); // only the first wave has started
      const final = populateRightOnRed([route], { fetcher, callBudget });
      release();
      await Promise.all([early, final]);
      expect(urls).toHaveLength(12);
      expect(new Set(urls).size).toBe(12);
      expect(callBudget.remaining).toBe(MAX_MAPILLARY_CALLS - 12);
    });

    it('an aborted lookup refunds the calls of clusters it never started and releases their in-flight entries', async () => {
      const callBudget = { remaining: MAX_MAPILLARY_CALLS };
      const { route } = routeWithLights(12, { turn: 'turn-right', spacingM: 450 });
      const ac = new AbortController();
      let started = 0;
      const fetcher: MapillaryFetcher = (_u, _h, signal) => {
        started++;
        return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
      };
      const p = populateRightOnRed([route], { fetcher, callBudget, signal: ac.signal });
      await Promise.resolve();
      ac.abort();
      await p;
      expect(callBudget.remaining).toBe(MAX_MAPILLARY_CALLS - started);
      // The never-started lights are not left "in flight": a later lookup calls for them.
      const { fetcher: f2, calls } = recordingFetcher([]);
      await populateRightOnRed([route], { fetcher: f2 });
      expect(calls.length).toBeGreaterThanOrEqual(12 - started);
    });

    it('an early lookup and the final lookup of one request share the 16-call cap via callBudget', async () => {
      const callBudget = { remaining: MAX_MAPILLARY_CALLS };
      const a = routeWithLights(12, { turn: 'turn-right', spacingM: 450 });
      const b = routeWithLights(12, { turn: 'turn-right', spacingM: 450, startM: 20_000 });
      const { fetcher, calls } = recordingFetcher([]);
      await populateRightOnRed([a.route], { fetcher, callBudget });
      expect(calls).toHaveLength(12);
      await populateRightOnRed([a.route, b.route], { fetcher, callBudget }); // a is cached now
      expect(calls).toHaveLength(16);
      expect(callBudget.remaining).toBe(0);
    });

    it('a failed cluster call marks every member as recently failed (no retry storm)', async () => {
      const { route } = routeWithLights(2, { turn: 'turn-right', spacingM: 150 });
      const { fetcher, calls } = recordingFetcher([], { fail: 'throw' });
      await populateRightOnRed([route], { fetcher });
      expect(mapillaryCacheStats().failures).toBe(2);
      await populateRightOnRed([routeWithLights(2, { turn: 'turn-right', spacingM: 150 }).route], { fetcher });
      expect(calls).toHaveLength(1);
    });
  });

  it.each([
    ['throws (HTTP 500)', 'throw' as const],
    ['rejects (network error)', 'reject' as const],
  ])('never throws when Mapillary %s; turnOnRed stays undefined and nothing is cached', async (_label, fail) => {
    const { route, controls } = routeWithLights(3, { turn: 'turn-right', spacingM: 450 });
    const { fetcher, calls } = recordingFetcher([], { fail });
    const logs = consoleSpies();
    await expect(populateRightOnRed([route], { fetcher })).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(controls.every((c) => c.turnOnRed === undefined)).toBe(true);
    expect(mapillaryCacheStats().entries).toBe(0);
    expect(loggedText(logs)).toBe(''); // never spams logs
  });

  it('never throws when the fetcher hangs until aborted (timeout / deadline)', async () => {
    const { route, controls } = routeWithLights(1, { turn: 'turn-right' });
    const ac = new AbortController();
    const fetcher: MapillaryFetcher = (_u, _h, signal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
    const p = populateRightOnRed([route], { fetcher, signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(p).resolves.toBeUndefined();
    expect(controls[0].turnOnRed).toBeUndefined();
  });

  it('does nothing when the signal is already aborted', async () => {
    const { route, controls } = routeWithLights(2, { turn: 'turn-right' });
    const { fetcher, calls } = recordingFetcher([]);
    const ac = new AbortController();
    ac.abort();
    await populateRightOnRed([route], { fetcher, signal: ac.signal });
    expect(calls).toHaveLength(0);
    expect(controls.every((c) => c.turnOnRed === undefined)).toBe(true);
  });

  it('after a Mapillary failure applySignalEstimates still estimates from the other features', async () => {
    const { route, controls } = routeWithLights(1, { turn: 'turn-right' });
    const { fetcher } = recordingFetcher([], { fail: 'throw' });
    const sources = new Map<TrafficControl, TurnOnRedSource>();
    await populateRightOnRed([route], { fetcher, turnOnRedSourceByControl: sources });
    applySignalEstimates(route, { turnOnRedSourceByControl: sources, featuresByControl: new Map([[controls[0], MINOR_ONTO_MAJOR]]) });
    const e = controls[0].estimate!;
    expect(controls[0].turnOnRed).toBeUndefined();
    expect(e.sources).toEqual(['osm']);
    expect(e.waitS).toBeGreaterThanOrEqual(6);
    expect(e.waitS).toBeLessThanOrEqual(10); // unknown rule: turn on red assumed OK
    expect(e.redChance).toBeGreaterThan(0);
  });

  it('with MAPILLARY_TOKEN set the default fetcher sends the token only as an Authorization: OAuth header', async () => {
    process.env.MAPILLARY_TOKEN = SECRET;
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, init });
      return jsonResponse({ data: [] });
    });
    const logs = consoleSpies();
    const { route, controls } = routeWithLights(2, { turn: 'turn-right', spacingM: 450 });
    await populateRightOnRed([route]);
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(new URL(call.url).hostname).toBe('graph.mapillary.com');
      expect(call.url).not.toContain(SECRET);
      expect(decodeURIComponent(call.url)).not.toContain(SECRET);
      expect(call.url).not.toMatch(/access_token|token=/i);
      const headers = call.init!.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`OAuth ${SECRET}`);
    }
    expect(controls.every((c) => c.turnOnRed === undefined)).toBe(true);
    expect(JSON.stringify(route)).not.toContain(SECRET);
    expect(loggedText(logs)).not.toContain(SECRET);
  });

  it('with MAPILLARY_TOKEN set, HTTP 500 and network errors from the default fetcher are swallowed silently', async () => {
    process.env.MAPILLARY_TOKEN = SECRET;
    const responses = [() => new Response('boom', { status: 500 }), () => Promise.reject(new TypeError('fetch failed')), () => Promise.reject(new DOMException('timed out', 'TimeoutError'))];
    for (const make of responses) {
      resetMapillaryCache();
      vi.restoreAllMocks();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => make() as Promise<Response>);
      const logs = consoleSpies();
      const { route, controls } = routeWithLights(2, { turn: 'turn-right' });
      await expect(populateRightOnRed([route])).resolves.toBeUndefined();
      expect(controls.every((c) => c.turnOnRed === undefined)).toBe(true);
      expect(loggedText(logs)).not.toContain(SECRET);
      expect(JSON.stringify(route)).not.toContain(SECRET);
    }
  });
});

// ---------------------------------------------------------------------------
// OSM feature extraction (parseOverpassResponse -> matchControls -> estimates)
// ---------------------------------------------------------------------------

function makeWay(id: number, nodeIds: number[], coords: LatLng[], tags: Record<string, string>): OverpassWay {
  return { type: 'way', id, nodes: nodeIds, geometry: coords.map((c) => ({ lat: c.lat, lon: c.lng })), tags };
}
const makeNode = (id: number, p: LatLng, tags: Record<string, string>): OverpassNode => ({ type: 'node', id, lat: p.lat, lon: p.lng, tags });
const northRoute = (len = 1200) => makeRoute([atRoute(0), atRoute(len)]);

describe('OSM feature extraction', () => {
  it('parseOverpassResponse keeps lanes, turn:lanes and maxspeed (and drops unrelated tags)', () => {
    const p = atRoute(300);
    const parsed = parseOverpassResponse({
      elements: [
        { type: 'node', id: 2, lat: p.lat, lon: p.lng, tags: { highway: 'traffic_signals' } },
        {
          type: 'way',
          id: 100,
          nodes: [1, 2, 3],
          geometry: [atRoute(250), p, atRoute(350)].map((c) => ({ lat: c.lat, lon: c.lng })),
          tags: {
            highway: 'primary',
            name: 'El Camino Real',
            lanes: '4',
            'lanes:forward': '2',
            'lanes:backward': '2',
            'turn:lanes': 'left|through|through;right',
            'turn:lanes:forward': 'through|right',
            'turn:lanes:backward': 'left|through',
            maxspeed: '35 mph',
            surface: 'asphalt',
            lit: 'yes',
          },
        },
      ],
    } satisfies OverpassResponse);
    expect(parsed.ways).toHaveLength(1);
    expect(parsed.ways[0].tags).toEqual({
      highway: 'primary',
      name: 'El Camino Real',
      lanes: '4',
      'lanes:forward': '2',
      'lanes:backward': '2',
      'turn:lanes': 'left|through|through;right',
      'turn:lanes:forward': 'through|right',
      'turn:lanes:backward': 'left|through',
      maxspeed: '35 mph',
    });
  });

  it('matchControls fills controlOsmFeatures for a signal: route/cross road class, lanes, turn lanes, speed and leg count', () => {
    const p = atRoute(300);
    const main = makeWay(100, [1, 2, 3], [atRoute(0), p, atRoute(600)], {
      highway: 'primary',
      name: 'El Camino Real',
      lanes: '4',
      'turn:lanes': 'through|through;right',
      maxspeed: '35 mph',
    });
    const cross = makeWay(101, [10, 2, 12], [atRoute(300, -60), p, atRoute(300, 60)], { highway: 'residential', name: 'Oak Avenue', lanes: '2' });
    const controls = matchControls(northRoute(), [makeNode(2, p, { highway: 'traffic_signals' })], [main, cross]);
    expect(controls).toHaveLength(1);
    expect(controls[0]).toMatchObject({ kind: 'signal', crossStreet: 'Oak Ave' });
    const f = controlOsmFeatures.get(controls[0])!;
    expect(f).toBeDefined();
    expect(f.routeHighway).toBe('primary');
    expect(f.routeLanes).toBe(2); // 4 lanes two-way -> 2 per direction
    expect(f.routeTurnLanes).toBe('through|through;right');
    expect(f.routeMaxspeedMs).toBeCloseTo(35 * 0.44704, 4);
    expect(f.crossHighway).toBe('residential');
    expect(f.crossLanes).toBe(1);
    expect(f.legCount).toBe(4);
  });

  it('counts a T-junction as 3 legs and reads the most major crossing way', () => {
    const p = atRoute(300);
    const main = makeWay(100, [1, 2, 3], [atRoute(0), p, atRoute(600)], { highway: 'secondary', oneway: 'yes', lanes: '3' });
    const stem = makeWay(101, [2, 12], [p, atRoute(300, 60)], { highway: 'tertiary', name: 'Side Street' });
    const controls = matchControls(northRoute(), [makeNode(2, p, { highway: 'traffic_signals' })], [main, stem]);
    const f = controlOsmFeatures.get(controls[0])!;
    expect(f.legCount).toBe(3);
    expect(f.routeLanes).toBe(3); // oneway: all lanes
    expect(f.crossHighway).toBe('tertiary');
  });

  it('picks the most major of several crossing ways', () => {
    const p = atRoute(300);
    const main = makeWay(100, [1, 2, 3], [atRoute(0), p, atRoute(600)], { highway: 'residential' });
    const eastWest = makeWay(101, [10, 2, 12], [atRoute(300, -60), p, atRoute(300, 60)], { highway: 'primary', lanes: '4' });
    const service = makeWay(102, [2, 13], [p, atRoute(300, 40)], { highway: 'service' });
    const controls = matchControls(northRoute(), [makeNode(2, p, { highway: 'traffic_signals' })], [main, eastWest, service]);
    const f = controlOsmFeatures.get(controls[0])!;
    expect(f.routeHighway).toBe('residential');
    expect(f.crossHighway).toBe('primary');
    expect(f.crossLanes).toBe(2);
  });

  it('directional lane tags win over the total lane count', () => {
    const p = atRoute(300);
    const main = makeWay(100, [1, 2, 3], [atRoute(0), p, atRoute(600)], {
      highway: 'primary',
      lanes: '5',
      'lanes:forward': '3',
      'lanes:backward': '2',
      'turn:lanes:forward': 'left|through|right',
    });
    const controls = matchControls(northRoute(), [makeNode(2, p, { highway: 'traffic_signals' })], [main]);
    const f = controlOsmFeatures.get(controls[0])!;
    expect(f.routeLanes).toBe(3);
    expect(f.routeTurnLanes).toBe('left|through|right');
  });

  it('pedestrian signals also get features; stop signs and yields do not', () => {
    const pSig = atRoute(200);
    const pPed = atRoute(500);
    const pStop = atRoute(800);
    const main = makeWay(100, [1, 2, 3, 4, 5], [atRoute(0), pSig, pPed, pStop, atRoute(1000)], { highway: 'secondary', lanes: '2' });
    const cross = makeWay(101, [10, 2, 11], [atRoute(200, -50), pSig, atRoute(200, 50)], { highway: 'residential' });
    const controls = matchControls(
      northRoute(),
      [
        makeNode(2, pSig, { highway: 'traffic_signals' }),
        makeNode(3, pPed, { highway: 'crossing', crossing: 'traffic_signals' }),
        makeNode(4, pStop, { highway: 'stop' }),
      ],
      [main, cross],
    );
    expect(controls.map((c) => c.kind)).toEqual(['signal', 'pedestrian-signal', 'stop-sign']);
    expect(controlOsmFeatures.get(controls[0])!.routeHighway).toBe('secondary');
    expect(controlOsmFeatures.get(controls[1])!.routeHighway).toBe('secondary');
    expect(controlOsmFeatures.has(controls[2])).toBe(false);
  });

  it('preserves and merges features when dual-carriageway signals within 35 m cluster into one control', () => {
    const p1 = atRoute(300);
    const p2 = atRoute(320);
    // Way A (first node): primary, no lane info, residential crossing.
    const wayA = makeWay(100, [1, 2, 3], [atRoute(0), p1, atRoute(310)], { highway: 'primary' });
    const crossA = makeWay(101, [10, 2, 11], [atRoute(300, -60), p1, atRoute(300, 60)], { highway: 'residential' });
    // Way B (second node): carries the lane/turn/speed detail and a bigger crossing road.
    const wayB = makeWay(102, [4, 5, 6], [atRoute(310), p2, atRoute(900)], {
      highway: 'primary',
      lanes: '6',
      'turn:lanes': 'left|through|through',
      maxspeed: '40 mph',
    });
    const crossB = makeWay(103, [20, 5, 21], [atRoute(320, -60), p2, atRoute(320, 60), atRoute(320, 80)], { highway: 'primary', lanes: '4' });
    const controls = matchControls(
      northRoute(),
      [makeNode(2, p1, { highway: 'traffic_signals' }), makeNode(5, p2, { highway: 'traffic_signals' })],
      [wayA, crossA, wayB, crossB],
    );
    expect(controls).toHaveLength(1);
    expect(controls[0].kind).toBe('signal');
    expect(controls[0].distanceM).toBeCloseTo(300, 0); // first node reported (equal priority)
    const f = controlOsmFeatures.get(controls[0])!;
    expect(f.routeHighway).toBe('primary');
    expect(f.routeLanes).toBe(3); // filled from the second node
    expect(f.routeTurnLanes).toBe('left|through|through');
    expect(f.routeMaxspeedMs).toBeCloseTo(40 * 0.44704, 4);
    expect(f.crossHighway).toBe('primary'); // most major crossing road wins
    expect(f.crossLanes).toBe(2);
    expect(f.legCount).toBe(4);
  });

  it('separate lights farther than 35 m apart keep their own features', () => {
    const p1 = atRoute(300);
    const p2 = atRoute(500);
    const main = makeWay(100, [1, 2, 3, 4, 5], [atRoute(0), p1, atRoute(400), p2, atRoute(900)], { highway: 'primary', lanes: '4' });
    const cross1 = makeWay(101, [10, 2, 11], [atRoute(300, -60), p1, atRoute(300, 60)], { highway: 'residential' });
    const cross2 = makeWay(102, [12, 4, 13], [atRoute(500, -60), p2, atRoute(500, 60)], { highway: 'secondary', lanes: '2' });
    const controls = matchControls(
      northRoute(),
      [makeNode(2, p1, { highway: 'traffic_signals' }), makeNode(4, p2, { highway: 'traffic_signals' })],
      [main, cross1, cross2],
    );
    expect(controls).toHaveLength(2);
    expect(controlOsmFeatures.get(controls[0])!.crossHighway).toBe('residential');
    expect(controlOsmFeatures.get(controls[1])!.crossHighway).toBe('secondary');
    expect(controlOsmFeatures.get(controls[0])).not.toBe(controlOsmFeatures.get(controls[1]));
  });

  it('end to end: Overpass JSON -> matchControls -> applySignalEstimates differentiates a major through from a minor approach', () => {
    const p1 = atRoute(300);
    const p2 = atRoute(700);
    const response: OverpassResponse = {
      elements: [
        { type: 'node', id: 2, lat: p1.lat, lon: p1.lng, tags: { highway: 'traffic_signals' } },
        { type: 'node', id: 4, lat: p2.lat, lon: p2.lng, tags: { highway: 'traffic_signals' } },
        // Route way: primary with a residential street crossing at p1 and a primary crossing at p2.
        makeWay(100, [1, 2, 3, 4, 5], [atRoute(0), p1, atRoute(500), p2, atRoute(1100)], { highway: 'primary', lanes: '4' }),
        makeWay(101, [10, 2, 11], [atRoute(300, -60), p1, atRoute(300, 60)], { highway: 'residential' }),
        makeWay(102, [12, 4, 13], [atRoute(700, -60), p2, atRoute(700, 60)], { highway: 'primary', lanes: '4' }),
      ],
    };
    const parsed = parseOverpassResponse(response);
    const route = northRoute(1100);
    route.trafficControls = matchControls(route, parsed.nodes, parsed.ways);
    expect(route.trafficControls).toHaveLength(2);
    applySignalEstimates(route, { featuresByControl: controlOsmFeatures, now: new Date('2026-12-03T20:00:00Z') });
    const [mainThrough, majorMajor] = route.trafficControls;
    expect(mainThrough.estimate!.basis).toContain('major arterial through');
    expect(majorMajor.estimate!.redChance).toBeGreaterThan(mainThrough.estimate!.redChance);
  });
});

// ---------------------------------------------------------------------------
// addTrafficControls integration (Overpass injected, Mapillary through mocked fetch)
// ---------------------------------------------------------------------------

/** One signal at 400 m on a primary road with a residential cross street; the route turns right there. */
function overpassScene(extraLights = 0) {
  const lightDistances = [400, ...Array.from({ length: extraLights }, (_, i) => 600 + i * 120)];
  const elements: OverpassResponse['elements'] = [];
  const allPoints: LatLng[] = [atRoute(0)];
  lightDistances.forEach((d) => allPoints.push(atRoute(d)));
  const endM = Math.max(2200, lightDistances[lightDistances.length - 1] + 200);
  allPoints.push(atRoute(endM));
  const nodeIds = allPoints.map((_, i) => i + 1);
  elements.push(makeWay(100, nodeIds, allPoints, { highway: 'primary', name: 'Main Street', lanes: '4' }));
  lightDistances.forEach((d, i) => {
    const id = i + 2; // nodeIds[i + 1]
    const p = atRoute(d);
    elements.push({ type: 'node', id, lat: p.lat, lon: p.lng, tags: { highway: 'traffic_signals' } });
    elements.push(makeWay(200 + i, [1000 + i * 2, id, 1001 + i * 2], [atRoute(d, -60), p, atRoute(d, 60)], { highway: 'residential', name: `Cross ${i}` }));
  });
  const route = makeRoute([atRoute(0), atRoute(endM)], { maneuvers: lightDistances.map((d) => maneuver('turn-right', d)) });
  const fetcher: OverpassFetcher = async () => ({ elements });
  return { route, fetcher, lightDistances };
}

describe('addTrafficControls (turn-on-red integration)', () => {
  it('queries Mapillary for the right-turn light, marks the sign, and records the mapillary source', async () => {
    process.env.MAPILLARY_TOKEN = SECRET;
    const { route, fetcher } = overpassScene();
    const mapCalls: Array<{ url: string; init?: RequestInit }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      mapCalls.push({ url, init });
      return jsonResponse({ data: [feature('sign', atRoute(400, 8), 180)] });
    });
    const logs = consoleSpies();
    const warning = await addTrafficControls([route], { fetcher });
    expect(warning).toBeUndefined();
    expect(mapCalls).toHaveLength(1);
    expect(mapCalls[0].url).not.toContain(SECRET);
    expect((mapCalls[0].init!.headers as Record<string, string>).Authorization).toBe(`OAuth ${SECRET}`);
    const [light] = route.trafficControls!;
    expect(light.kind).toBe('signal');
    expect(light.turnOnRed).toBe('prohibited');
    expect(controlTurnOnRedSources.get(light)).toBe('mapillary');
    expect(controlOsmFeatures.get(light)?.routeHighway).toBe('primary');
    applySignalEstimates(route, { featuresByControl: controlOsmFeatures, turnOnRedSourceByControl: controlTurnOnRedSources });
    expect(light.estimate!.sources).toEqual(['osm', 'mapillary']);
    expect(light.estimate!.basis).toContain('no turn on red');
    expect(JSON.stringify(route)).not.toContain(SECRET);
    expect(loggedText(logs)).not.toContain(SECRET);
  });

  it('uses the injected mapillaryFetcher without any network or token', async () => {
    const { route, fetcher } = overpassScene();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('network disabled');
    });
    const { fetcher: mapillaryFetcher, calls } = recordingFetcher([feature('sign', atRoute(400, 8), 180)]);
    await addTrafficControls([route], { fetcher, mapillaryFetcher });
    expect(calls).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(route.trafficControls![0].turnOnRed).toBe('prohibited');
  });

  it('with no MAPILLARY_TOKEN makes zero Mapillary calls and leaves turnOnRed undefined outside NYC', async () => {
    const { route, fetcher } = overpassScene();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ data: [] }));
    await addTrafficControls([route], { fetcher });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(route.trafficControls).toHaveLength(1);
    expect(route.trafficControls![0].turnOnRed).toBeUndefined();
    expect(controlTurnOnRedSources.has(route.trafficControls![0])).toBe(false);
  });

  it('20 distinct right-turn lights stay within the 16-call cap (nearby lights share calls)', async () => {
    process.env.MAPILLARY_TOKEN = SECRET;
    const { route, fetcher } = overpassScene(19); // 20 lights
    let mapCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mapCalls++;
      return jsonResponse({ data: [] });
    });
    await addTrafficControls([route], { fetcher });
    expect(route.trafficControls).toHaveLength(20);
    expect(mapCalls).toBeGreaterThan(0);
    expect(mapCalls).toBeLessThanOrEqual(16);
    expect(route.trafficControls!.filter((c) => c.turnOnRed === undefined)).toHaveLength(20); // no sign found = undecided
  });

  it('deduplicates the same light across alternative routes (one Mapillary call)', async () => {
    process.env.MAPILLARY_TOKEN = SECRET;
    const a = overpassScene();
    const b = overpassScene();
    let mapCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mapCalls++;
      return jsonResponse({ data: [feature('sign', atRoute(400, 8), 180)] });
    });
    await addTrafficControls([a.route, b.route], { fetcher: a.fetcher });
    expect(mapCalls).toBe(1);
    expect(a.route.trafficControls![0].turnOnRed).toBe('prohibited');
    expect(b.route.trafficControls![0].turnOnRed).toBe('prohibited');
  });

  it('does not query Mapillary when the route only goes straight or left through its lights', async () => {
    process.env.MAPILLARY_TOKEN = SECRET;
    const { route, fetcher } = overpassScene(3);
    route.maneuvers = [maneuver('turn-left', 400)];
    let mapCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      mapCalls++;
      return jsonResponse({ data: [] });
    });
    await addTrafficControls([route], { fetcher });
    expect(route.trafficControls!.length).toBeGreaterThan(0);
    expect(mapCalls).toBe(0);
  });

  it.each([
    ['HTTP 500', () => new Response('internal error', { status: 500 })],
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['a timeout', () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))],
    ['malformed JSON', () => new Response('<html>not json</html>', { status: 200 })],
  ])('survives %s from Mapillary: no throw, no warning, no turnOnRed, estimate still produced, token not logged', async (_label, make) => {
    process.env.MAPILLARY_TOKEN = SECRET;
    const { route, fetcher } = overpassScene();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => make() as Promise<Response>);
    const logs = consoleSpies();
    const warning = await addTrafficControls([route], { fetcher });
    expect(warning).toBeUndefined();
    const light = route.trafficControls![0];
    expect(light.turnOnRed).toBeUndefined();
    applySignalEstimates(route, { featuresByControl: controlOsmFeatures, turnOnRedSourceByControl: controlTurnOnRedSources });
    expect(light.estimate).toBeDefined();
    expect(light.estimate!.sources).toEqual(['osm']);
    expect(light.estimate!.waitS).toBeGreaterThanOrEqual(6);
    expect(light.estimate!.waitS).toBeLessThanOrEqual(10);
    expect(loggedText(logs)).not.toContain(SECRET);
    expect(JSON.stringify(route)).not.toContain(SECRET);
  });

  it('NYC lights are prohibited by the city rule without a token or Mapillary call', async () => {
    const times = { lat: 40.758, lng: -73.9855 };
    const p = destination(times, 0, 300);
    const nycRoute = makeRoute([times, destination(times, 0, 1000)], { maneuvers: [maneuver('turn-right', 300)] });
    const way = makeWay(100, [1, 2, 3], [times, p, destination(times, 0, 1000)], { highway: 'primary', name: 'Broadway', oneway: 'yes' });
    const cross = makeWay(101, [10, 2, 11], [destination(p, 270, 60), p, destination(p, 90, 60)], { highway: 'residential', name: 'W 45th St' });
    const fetcher: OverpassFetcher = async () => ({ elements: [{ type: 'node', id: 2, lat: p.lat, lon: p.lng, tags: { highway: 'traffic_signals' } }, way, cross] });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ data: [] }));
    await addTrafficControls([nycRoute], { fetcher });
    expect(fetchSpy).not.toHaveBeenCalled();
    const light = nycRoute.trafficControls![0];
    expect(light.turnOnRed).toBe('prohibited');
    expect(controlTurnOnRedSources.get(light)).toBe('city-rule');
    applySignalEstimates(nycRoute, { featuresByControl: controlOsmFeatures, turnOnRedSourceByControl: controlTurnOnRedSources });
    expect(light.estimate!.sources).toEqual(['osm', 'city-rule']);
    expect(light.estimate!.waitS).toBeGreaterThan(10);
  });
});
