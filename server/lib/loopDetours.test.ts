import { describe, expect, it } from 'vitest';
import { haversineM, withCumulativeDistance } from '../../src/shared/geo';
import { mphToMs } from '../../src/shared/units';
import type { LatLng, RoadSection, RouteCandidate, SpeedLimitSection } from '../../src/shared/types';
import { findLoopDetours, localStreetM, repairSkeleton, scanLoopForEnclaves } from './loopDetours';
import type { RoadStretch } from './routingShared';

const LAT0 = 37;
const LNG0 = -122;
const M_LAT = 111_320;
const M_LNG = 111_320 * Math.cos((LAT0 * Math.PI) / 180);
const at = (x: number, y: number): LatLng => ({ lat: LAT0 + y / M_LAT, lng: LNG0 + x / M_LNG });

/** A route along straight legs between (x, y) meter vertices, densified every 10 m. */
interface Leg {
  to: [number, number];
  mph: number;
  town?: boolean;
}
function route(start: [number, number], legs: Leg[], dataSource: RouteCandidate['dataSource'] = 'simulated'): RouteCandidate {
  const coords: LatLng[] = [at(...start)];
  const limits: SpeedLimitSection[] = [];
  const sections: RoadSection[] = [];
  let [x, y] = start;
  let d = 0;
  for (const leg of legs) {
    const len = Math.hypot(leg.to[0] - x, leg.to[1] - y);
    const n = Math.max(1, Math.round(len / 10));
    for (let i = 1; i <= n; i++) coords.push(at(x + ((leg.to[0] - x) * i) / n, y + ((leg.to[1] - y) * i) / n));
    limits.push({ startDistanceM: d, endDistanceM: d + len, limitMs: mphToMs(leg.mph) });
    sections.push({ startDistanceM: d, endDistanceM: d + len, kind: leg.town ? 'urban' : 'rural' });
    d += len;
    [x, y] = leg.to;
  }
  const points = withCumulativeDistance(coords);
  return {
    id: 't',
    flavor: 'thrilling',
    label: '',
    points,
    lengthM: points.at(-1)!.distanceM,
    travelTimeS: 0,
    noTrafficTravelTimeS: 0,
    trafficDelayS: 0,
    departureTime: '',
    arrivalTime: '',
    traffic: [],
    speedLimits: limits,
    maneuvers: [],
    roadSections: sections,
    dataSource,
  } as RouteCandidate;
}

describe('findLoopDetours', () => {
  it('finds a dead-end spur at a waypoint and anchors it on the through road', () => {
    const r = route([0, 0], [
      { to: [3000, 0], mph: 45 },
      { to: [3000, 500], mph: 45 },
      { to: [3000, 0], mph: 45 },
      { to: [6000, 0], mph: 45 },
    ]);
    const via = at(3000, 520);
    const rep = findLoopDetours(r, [at(0, 0), via, at(0, 0)]);
    expect(rep.detours).toHaveLength(1);
    const d = rep.detours[0];
    expect(d.kind).toBe('spur');
    expect(d.startM).toBeGreaterThan(2950);
    expect(d.startM).toBeLessThan(3050);
    expect(d.endM).toBeGreaterThan(3950);
    expect(haversineM(d.anchor, at(2940, 0))).toBeLessThan(80);
    expect(rep.detourM).toBeCloseTo(d.endM - d.startM, 0);
  });

  it('finds a residential excursion between faster roads', () => {
    const r = route([0, 0], [
      { to: [2000, 0], mph: 45 },
      { to: [2000, 400], mph: 25, town: true },
      { to: [2400, 400], mph: 25, town: true },
      { to: [2400, 0], mph: 25, town: true },
      { to: [5000, 0], mph: 45 },
    ]);
    const rep = findLoopDetours(r, [at(0, 0), at(2200, 420), at(0, 0)]);
    expect(rep.detours).toHaveLength(1);
    expect(rep.detours[0].kind).toBe('residential');
    expect(rep.detours[0].startM).toBeCloseTo(2000, -2);
    expect(rep.detours[0].endM).toBeCloseTo(3200, -2);
    expect(haversineM(rep.detours[0].anchor, at(1940, 0))).toBeLessThan(80);
  });

  it('leaves slow twisty roads outside town alone', () => {
    const r = route([0, 0], [
      { to: [2000, 0], mph: 45 },
      { to: [2000, 400], mph: 25 },
      { to: [2400, 400], mph: 25 },
      { to: [2400, 0], mph: 25 },
      { to: [5000, 0], mph: 45 },
    ]);
    expect(findLoopDetours(r, [at(0, 0), at(2200, 420), at(0, 0)]).detours).toEqual([]);
  });

  it('leaves a waypoint on the through road alone', () => {
    const r = route([0, 0], [
      { to: [2000, 0], mph: 45 },
      { to: [2000, 400], mph: 25, town: true },
      { to: [2400, 400], mph: 25, town: true },
      { to: [2400, 0], mph: 25, town: true },
      { to: [5000, 0], mph: 45 },
    ]);
    expect(findLoopDetours(r, [at(0, 0), at(4000, 30), at(0, 0)]).detours).toEqual([]);
  });

  it('ignores waypoints the route never came near', () => {
    const r = route([0, 0], [
      { to: [3000, 0], mph: 45 },
      { to: [3000, 500], mph: 45 },
      { to: [3000, 0], mph: 45 },
    ]);
    expect(findLoopDetours(r, [at(0, 0), at(3000, 5000), at(0, 0)]).detours).toEqual([]);
  });

  it('does not call a whole-town loop a detour', () => {
    const r = route([0, 0], [
      { to: [800, 0], mph: 25, town: true },
      { to: [800, 800], mph: 25, town: true },
      { to: [0, 800], mph: 25, town: true },
      { to: [0, 0], mph: 25, town: true },
    ]);
    expect(findLoopDetours(r, [at(0, 0), at(800, 400), at(0, 0)]).detours).toEqual([]);
  });

  it('suggests a better start when asked and the loop starts on residential streets', () => {
    const r = route([0, 0], [
      { to: [600, 0], mph: 25, town: true },
      { to: [6000, 0], mph: 45 },
      { to: [6000, 3000], mph: 45 },
    ]);
    const sk = [at(0, 0), at(6000, 3000), at(0, 0)];
    expect(findLoopDetours(r, sk).betterStart).toBeUndefined();
    const better = findLoopDetours(r, sk, { relocateStart: true }).betterStart!;
    expect(haversineM(better, at(680, 0))).toBeLessThan(60);
  });
});

describe('repairSkeleton', () => {
  it('moves detoured waypoints and the start/end', () => {
    const sk = [at(0, 0), at(3000, 0), at(3000, 3000), at(0, 0)];
    const out = repairSkeleton(sk, {
      detours: [{ viaIndex: 2, kind: 'spur', startM: 0, endM: 1, anchor: at(2500, 2500) }],
      detourM: 1,
      betterStart: at(500, 0),
    });
    expect(out).toEqual([at(500, 0), at(3000, 0), at(2500, 2500), at(500, 0)]);
    expect(sk[2]).toEqual(at(3000, 3000));
  });

  it('merges waypoints that land on the same anchor', () => {
    const sk = [at(0, 0), at(3000, 0), at(3100, 100), at(0, 0)];
    const anchor = at(2900, 0);
    const out = repairSkeleton(sk, {
      detours: [
        { viaIndex: 1, kind: 'residential', startM: 0, endM: 1, anchor },
        { viaIndex: 2, kind: 'residential', startM: 0, endM: 1, anchor },
      ],
      detourM: 1,
    });
    expect(out).toEqual([at(0, 0), anchor, at(0, 0)]);
  });
});

describe('findLoopDetours: what is not a neighborhood detour', () => {
  const uLegs = (town: boolean): Leg[] => [
    { to: [2000, 0], mph: 45 },
    { to: [2000, 400], mph: 25, town },
    { to: [2400, 400], mph: 25, town },
    { to: [2400, 0], mph: 25, town },
    { to: [5000, 0], mph: 45 },
  ];

  it('a highway that slows down along a small town main street (same road name)', () => {
    const r = route([0, 0], uLegs(true));
    const stretches = [{ name: 'Main Street', startDistanceM: 0, endDistanceM: r.lengthM }];
    expect(findLoopDetours(r, [at(0, 0), at(2200, 420), at(0, 0)], { stretches }).detours).toEqual([]);
    // Turning off onto another street is a detour.
    const turned = [
      { name: 'Main Street', startDistanceM: 0, endDistanceM: 2000 },
      { name: 'Maple Court', startDistanceM: 2000, endDistanceM: 3200 },
      { name: 'Main Street', startDistanceM: 3200, endDistanceM: r.lengthM },
    ];
    expect(findLoopDetours(r, [at(0, 0), at(2200, 420), at(0, 0)], { stretches: turned }).detours).toHaveLength(1);
  });

  it('a slow stretch that goes somewhere, on estimated (OSRM) speeds; TomTom town streets still count', () => {
    const legs: Leg[] = [
      { to: [2000, 0], mph: 45 },
      { to: [3500, 300], mph: 25, town: true },
      { to: [5000, 0], mph: 25, town: true },
      { to: [14000, 0], mph: 45 },
    ];
    const sk = [at(0, 0), at(3500, 320), at(0, 0)];
    expect(findLoopDetours(route([0, 0], legs), sk).detours).toEqual([]);
    expect(findLoopDetours(route([0, 0], legs, 'tomtom'), sk).detours).toHaveLength(1);
  });
});

describe('findLoopDetours: harder spurs', () => {
  it('finds a dead end whose turnaround is past the waypoint', () => {
    const r = route([0, 0], [
      { to: [3000, 0], mph: 45 },
      { to: [3000, 560], mph: 45 },
      { to: [3000, 0], mph: 45 },
      { to: [6000, 0], mph: 45 },
    ]);
    // The waypoint snapped 60 m short of the street's end, where the route turns around.
    const rep = findLoopDetours(r, [at(0, 0), at(3000, 500), at(0, 0)]);
    expect(rep.detours).toHaveLength(1);
    expect(rep.detours[0].kind).toBe('spur');
    expect(haversineM(rep.detours[0].anchor, at(2940, 0))).toBeLessThan(80);
  });

  it('matches each waypoint where the route first visits it', () => {
    // Out to a dead end at the first waypoint, on to the second (also a dead end), then home past the first again.
    const r = route([0, 0], [
      { to: [3000, 0], mph: 45 },
      { to: [3000, 500], mph: 45 },
      { to: [3000, 0], mph: 45 },
      { to: [6000, 0], mph: 45 },
      { to: [6000, 500], mph: 45 },
      { to: [6000, 0], mph: 45 },
      { to: [6000, -2000], mph: 45 },
      { to: [3000, 480], mph: 45 },
    ]);
    const rep = findLoopDetours(r, [at(0, 0), at(3000, 500), at(6000, 500), at(0, 0)]);
    expect(rep.detours.map((d) => d.viaIndex)).toEqual([1, 2]);
  });

  it('finds a long (> 1500 m) spur beyond the pre-extracted table window', () => {
    const r = route([0, 0], [
      { to: [4000, 0], mph: 45 },
      { to: [4000, 2000], mph: 45 },
      { to: [4000, 0], mph: 45 },
      { to: [12000, 0], mph: 45 },
    ]);
    const rep = findLoopDetours(r, [at(0, 0), at(4000, 2010), at(0, 0)]);
    expect(rep.detours).toHaveLength(1);
    expect(rep.detours[0].kind).toBe('spur');
    expect(rep.detours[0].endM - rep.detours[0].startM).toBeGreaterThan(3800);
    expect(haversineM(rep.detours[0].anchor, at(3940, 0))).toBeLessThan(80);
  });
});

describe('findLoopDetours: driveways', () => {
  const L = (x: number, y: number, mph = 45): Leg => ({ to: [x, y], mph });

  it('flags a 60 m driveway at a via while the main road continues straight', () => {
    const r = route([0, 0], [L(3000, 0), L(3000, 60), L(3000, 0), L(6000, 0)]);
    const rep = findLoopDetours(r, [at(0, 0), at(3000, 80), at(0, 0)]);
    expect(rep.detours).toHaveLength(1);
    const d = rep.detours[0];
    expect(d.kind).toBe('spur');
    expect(Math.abs(d.startM - 3000)).toBeLessThan(30);
    expect(Math.abs(d.endM - 3120)).toBeLessThan(30);
    expect(haversineM(d.anchor, at(2940, 0))).toBeLessThan(80);
  });

  it('flags the same driveway when the route turns at the junction instead of going straight', () => {
    const r = route([0, 0], [L(3000, 0), L(3000, 60), L(3000, 0), L(3000, -3000)]);
    const rep = findLoopDetours(r, [at(0, 0), at(3000, 80), at(0, 0)]);
    expect(rep.detours).toHaveLength(1);
    expect(rep.detours[0].kind).toBe('spur');
    expect(Math.abs(rep.detours[0].startM - 3000)).toBeLessThan(30);
  });

  it('leaves a tight hairpin (two carriageways 25 m apart) alone', () => {
    const r = route([0, 0], [L(3100, 0), L(3100, 25), L(3000, 25), L(2800, 800)]);
    expect(findLoopDetours(r, [at(0, 0), at(3100, 12), at(0, 0)]).detours).toEqual([]);
  });

  it('leaves a 20 m stub alone', () => {
    const r = route([0, 0], [L(3000, 0), L(3000, 20), L(3000, 0), L(6000, 0)]);
    expect(findLoopDetours(r, [at(0, 0), at(3000, 25), at(0, 0)]).detours).toEqual([]);
  });

  it('moves a start on an 80 m driveway to the road, 40 m past its end', () => {
    const r = route([0, 80], [L(0, 0), L(3000, 0), L(3000, -3000), L(-3000, -3000), L(-3000, 0), L(0, 0), L(0, 80)]);
    const rep = findLoopDetours(r, [at(0, 80), at(3000, -3000), at(0, 80)]);
    expect(rep.detours).toEqual([]);
    expect(rep.startOnSpur).toBe(true);
    // 80 m stem + 40 m past the junction = 120 m along the route: 40 m east of the driveway's mouth.
    expect(haversineM(rep.betterStart!, at(40, 0))).toBeLessThan(30);
  });

  it('keeps a start on a through road (leaves one way, returns another)', () => {
    const r = route([0, 0], [L(3000, 0), L(3000, 3000), L(0, 3000), L(0, 0)]);
    const rep = findLoopDetours(r, [at(0, 0), at(3000, 3000), at(0, 0)]);
    expect(rep.betterStart).toBeUndefined();
    expect(rep.startOnSpur).toBeUndefined();
  });

  it('leaves a long shared start stem (800 m) alone', () => {
    const r = route([0, 0], [L(800, 0), L(800, 3000), L(4800, 3000), L(4800, 0), L(800, 0), L(0, 0)]);
    const rep = findLoopDetours(r, [at(0, 0), at(4800, 3000), at(0, 0)]);
    expect(rep.detours).toEqual([]);
    expect(rep.betterStart).toBeUndefined();
    expect(rep.startOnSpur).toBeUndefined();
  });
});

describe('scanLoopForEnclaves (whole loop)', () => {
  /** 3 km through road, a 600 m pocket of local streets (an S through a subdivision), 3 km through road, home. */
  const pocket = (mph: number, town: boolean, source: RouteCandidate['dataSource'] = 'tomtom') =>
    route(
      [0, 0],
      [
        { to: [3000, 0], mph: 45 },
        { to: [3000, 200], mph, town },
        { to: [3200, 200], mph, town },
        { to: [3200, 400], mph, town },
        { to: [6200, 400], mph: 45 },
        { to: [6200, 3000], mph: 45 },
        { to: [0, 3000], mph: 45 },
        { to: [0, 0], mph: 45 },
      ],
      source,
    );
  const names = (r: RouteCandidate, inside: string[], outside = 'Skyline Blvd', extra: Partial<RoadStretch> = {}): RoadStretch[] => [
    { name: outside, startDistanceM: 0, endDistanceM: 3000 },
    { name: inside[0], startDistanceM: 3000, endDistanceM: 3200, ...extra },
    { name: inside[1] ?? inside[0], startDistanceM: 3200, endDistanceM: 3400, ...extra },
    { name: inside[2] ?? inside[0], startDistanceM: 3400, endDistanceM: 3600, ...extra },
    { name: outside, startDistanceM: 3600, endDistanceM: r.lengthM },
  ];
  const turnsAt = (r: RouteCandidate, ds: number[]) => {
    r.maneuvers = ds.map((d, i) => ({ distanceM: d, type: i % 2 ? 'turn-left' : 'turn-right', instruction: '', likelyStop: false }));
    return r;
  };

  it('finds a subdivision the router cut through, away from any waypoint', () => {
    const r = turnsAt(pocket(25, true), [3000, 3200, 3400, 3600]);
    const scan = scanLoopForEnclaves(r, names(r, ['Maple Ct', 'Oak Cir', 'Elm Ct']));
    expect(scan.enclaves).toHaveLength(1);
    expect(scan.enclaves[0].startM).toBeCloseTo(3000, -2);
    expect(scan.enclaves[0].endM).toBeCloseTo(3600, -2);
    expect(scan.enclaves[0].evidence).toEqual(expect.arrayContaining(['turned-off', 'many-turns', 'subdivision-names']));
    expect(scan.share).toBeCloseTo(scan.enclaveM / r.lengthM, 6);
  });

  it('counts 30 mph subdivision streets on TomTom routes', () => {
    const r = turnsAt(pocket(30, true), [3000, 3200, 3400, 3600]);
    expect(scanLoopForEnclaves(r, names(r, ['Maple Ct', 'Oak Cir', 'Elm Ct'])).enclaves).toHaveLength(1);
  });

  it('leaves a main street that keeps its name alone', () => {
    const r = turnsAt(pocket(25, true), [3000, 3200, 3400, 3600]);
    const main = names(r, ['Main St'], 'Main St');
    expect(scanLoopForEnclaves(r, main).enclaves).toEqual([]);
  });

  it('leaves numbered routes alone', () => {
    const r = turnsAt(pocket(25, true), [3000, 3200, 3400, 3600]);
    expect(scanLoopForEnclaves(r, names(r, ['Maple Ct', 'Oak Cir', 'Elm Ct'], 'Skyline Blvd', { ref: 'CA 9' })).enclaves).toEqual([]);
  });

  it('leaves slow twisty roads outside town alone', () => {
    const r = turnsAt(pocket(25, false), [3000, 3200, 3400, 3600]);
    expect(scanLoopForEnclaves(r, names(r, ['Old Canyon Rd'])).enclaves).toEqual([]);
  });

  it('needs more than local streets and a turn: one piece of evidence is not enough', () => {
    const r = turnsAt(pocket(25, true), [3000, 3600]);
    expect(scanLoopForEnclaves(r, names(r, ['Old Mill Rd'])).enclaves).toEqual([]);
  });

  it('uses OSRM raw speeds and side-street counts for a straight-across cut-through', () => {
    const r = turnsAt(pocket(45, false, 'simulated'), [3000, 3600]);
    const busy = names(r, ['Hillview Rd'], 'Skyline Blvd', { rawSpeedMs: 6.9, crossings: 2 });
    const scan = scanLoopForEnclaves(r, busy);
    expect(scan.enclaves).toHaveLength(1);
    expect(scan.enclaves[0].evidence).toEqual(expect.arrayContaining(['turned-off', 'many-crossings']));
    // Same slow road with hardly any side streets: a country lane, not a neighborhood.
    expect(scanLoopForEnclaves(r, names(r, ['Hillview Rd'], 'Skyline Blvd', { rawSpeedMs: 6.9, crossings: 0 })).enclaves).toEqual([]);
    // Faster raw speed: a through road.
    expect(scanLoopForEnclaves(r, names(r, ['Hillview Rd'], 'Skyline Blvd', { rawSpeedMs: 12, crossings: 2 })).enclaves).toEqual([]);
  });

  it('reports the drive starting on neighborhood streets as a stem, not a cut-through', () => {
    const r = route([0, 0], [
      { to: [400, 0], mph: 25, town: true },
      { to: [400, 400], mph: 25, town: true },
      { to: [6000, 400], mph: 45 },
      { to: [6000, 3000], mph: 45 },
      { to: [0, 3000], mph: 45 },
      { to: [0, 0], mph: 45 },
    ], 'tomtom');
    const scan = scanLoopForEnclaves(r);
    expect(scan.enclaves).toEqual([]);
    expect(scan.stemM).toBeGreaterThan(700);
  });

  it('measures local street on a probe route', () => {
    const r = pocket(25, true);
    expect(localStreetM(r)).toBeGreaterThan(500);
    expect(localStreetM(route([0, 0], [{ to: [2000, 0], mph: 45 }], 'tomtom'))).toBe(0);
  });
});
