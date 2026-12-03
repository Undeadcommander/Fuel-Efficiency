import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destination, withCumulativeDistance } from '../../src/shared/geo';
import type { LatLng, Maneuver, RoadSection, RouteCandidate } from '../../src/shared/types';
import {
  addTrafficControls,
  applyControlStopsToManeuvers,
  defaultOverpassFetcher,
  matchControls,
  nonMotorwaySpans,
  resetTrafficControlsState,
  TRAFFIC_CONTROLS_WARNING,
  type OverpassFetcher,
  type OverpassNode,
  type OverpassResponse,
  type OverpassWay,
} from './trafficControls';

const ORIGIN: LatLng = { lat: 37.4419, lng: -122.143 };

/** Returns a coordinate `distanceM` along `bearing` from `ORIGIN`, shifted laterally by `offsetRightM`. */
function atRoute(distanceM: number, bearing = 0, offsetRightM = 0): LatLng {
  const base = distanceM === 0 ? ORIGIN : destination(ORIGIN, bearing, distanceM);
  if (offsetRightM === 0) return base;
  return destination(base, (bearing + 90) % 360, offsetRightM);
}

function makeRoute(
  coords: LatLng[],
  opts: {
    id?: string;
    roadSections?: RoadSection[];
    maneuvers?: Maneuver[];
  } = {},
): RouteCandidate {
  const points = withCumulativeDistance(coords);
  const lengthM = points.at(-1)?.distanceM ?? 0;
  return {
    id: opts.id ?? 'test-route',
    flavor: 'eco',
    label: 'Test Route',
    points,
    lengthM,
    travelTimeS: Math.round(lengthM / 13.4),
    noTrafficTravelTimeS: Math.round(lengthM / 13.4),
    trafficDelayS: 0,
    departureTime: '2026-12-03T10:00:00Z',
    arrivalTime: '2026-12-03T10:15:00Z',
    traffic: [],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: 15.6 }],
    maneuvers: opts.maneuvers ?? [],
    roadSections: opts.roadSections ?? [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'urban' }],
    dataSource: 'tomtom',
  };
}

function makeWay(id: number, nodeIds: number[], coords: LatLng[], tags: Record<string, string>): OverpassWay {
  return {
    type: 'way',
    id,
    nodes: nodeIds,
    geometry: coords.map((c) => ({ lat: c.lat, lon: c.lng })),
    tags,
  };
}

function makeNode(id: number, p: LatLng, tags: Record<string, string>): OverpassNode {
  return {
    type: 'node',
    id,
    lat: p.lat,
    lon: p.lng,
    tags,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('trafficControls', () => {
  beforeEach(() => {
    resetTrafficControlsState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. excludes a cross-street stop sign on a perpendicular crossing way within 12 m of the route', () => {
    const route = makeRoute([atRoute(0), atRoute(500), atRoute(1000)]);

    const mainCoords = [atRoute(0), atRoute(300), atRoute(600)];
    const mainWay = makeWay(100, [1, 2, 3], mainCoords, { highway: 'secondary', name: 'Middlefield Road' });

    // Cross street runs east-west (bearing 90 deg) through the intersection at d=300m.
    // Stop sign is 8 m west of the route on the cross street (within MAX_MATCH_DIST_M = 12 m).
    const crossStopPt = atRoute(300, 0, -8);
    const crossCoords = [atRoute(300, 0, -80), crossStopPt, atRoute(300), atRoute(300, 0, 80)];
    const crossWay = makeWay(101, [10, 11, 2, 12], crossCoords, { highway: 'residential', name: 'Oak Avenue' });
    const crossStopNode = makeNode(11, crossStopPt, { highway: 'stop' });

    const controls = matchControls(route, [crossStopNode], [mainWay, crossWay]);
    expect(controls).toEqual([]);
  });

  it('2. includes on-route stop signs, all-way stops, and yield signs with accurate distance, coordinates, and kind', () => {
    const route = makeRoute([atRoute(0), atRoute(1000)]);

    const pStop = atRoute(200);
    const pAllWay = atRoute(450);
    const pYield = atRoute(700);

    const way = makeWay(
      200,
      [1, 2, 3, 4, 5],
      [atRoute(0), pStop, pAllWay, pYield, atRoute(1000)],
      { highway: 'tertiary', name: 'Alma Street' },
    );

    const nodes = [
      makeNode(2, pStop, { highway: 'stop' }),
      makeNode(3, pAllWay, { highway: 'stop', stop: 'all' }),
      makeNode(4, pYield, { highway: 'give_way' }),
    ];

    const controls = matchControls(route, nodes, [way]);
    expect(controls).toHaveLength(3);

    expect(controls[0].kind).toBe('stop-sign');
    expect(controls[0].distanceM).toBeCloseTo(200, 0);
    expect(controls[0].lat).toBeCloseTo(pStop.lat, 6);
    expect(controls[0].lng).toBeCloseTo(pStop.lng, 6);

    expect(controls[1].kind).toBe('all-way-stop');
    expect(controls[1].distanceM).toBeCloseTo(450, 0);
    expect(controls[1].lat).toBeCloseTo(pAllWay.lat, 6);
    expect(controls[1].lng).toBeCloseTo(pAllWay.lng, 6);

    expect(controls[2].kind).toBe('yield');
    expect(controls[2].distanceM).toBeCloseTo(700, 0);
    expect(controls[2].lat).toBeCloseTo(pYield.lat, 6);
    expect(controls[2].lng).toBeCloseTo(pYield.lng, 6);
  });

  describe('3. direction and oneway filtering', () => {
    it('filters direction=forward/backward and traffic_signals:direction tags relative to travel direction', () => {
      const route = makeRoute([atRoute(0), atRoute(1000)]);

      // Way geometry runs south-to-north (forward along way = northbound = matches route).
      const fwdWay = makeWay(
        300,
        [1, 2, 3, 4, 5, 6],
        [atRoute(0), atRoute(100), atRoute(200), atRoute(300), atRoute(400), atRoute(500)],
        { highway: 'secondary', name: 'Northbound Way' },
      );

      // Separate way from 500..1000 with geometry ordered north-to-south (travelAlongWay = 'backward').
      const bwdWay = makeWay(
        301,
        [10, 11, 12, 13],
        [atRoute(1000), atRoute(800), atRoute(650), atRoute(550)],
        { highway: 'secondary', name: 'Reversed Geometry Way' },
      );

      const nodes = [
        makeNode(2, atRoute(100), { highway: 'stop', direction: 'backward' }), // excluded (traveling forward)
        makeNode(3, atRoute(200), { highway: 'stop', direction: 'forward' }), // included
        makeNode(4, atRoute(300), { highway: 'traffic_signals', 'traffic_signals:direction': 'backward' }), // excluded
        makeNode(5, atRoute(400), {
          highway: 'traffic_signals',
          'traffic_signals:direction': 'forward',
          direction: 'backward', // overridden by traffic_signals:direction
        }), // included
        makeNode(11, atRoute(800), { highway: 'stop', direction: 'backward' }), // included (traveling backward along bwdWay)
        makeNode(12, atRoute(650), { highway: 'stop', direction: 'forward' }), // excluded (traveling backward along bwdWay)
      ];

      const controls = matchControls(route, nodes, [fwdWay, bwdWay]);
      expect(controls.map((c) => ({ kind: c.kind, d: Math.round(c.distanceM) }))).toEqual([
        { kind: 'stop-sign', d: 200 },
        { kind: 'signal', d: 400 },
        { kind: 'stop-sign', d: 800 },
      ]);
    });

    it('respects numeric degree bearings and cardinal directions', () => {
      // Route runs due north (0 deg).
      const route = makeRoute([atRoute(0), atRoute(1000)]);
      const way = makeWay(
        310,
        [1, 2, 3, 4, 5],
        [atRoute(0), atRoute(150), atRoute(300), atRoute(450), atRoute(600)],
        { highway: 'tertiary', name: 'Main Street' },
      );

      const nodes = [
        makeNode(2, atRoute(150), { highway: 'stop', direction: '20' }), // within 45 deg of 0 -> included
        makeNode(3, atRoute(300), { highway: 'stop', direction: '180' }), // opposite -> excluded
        makeNode(4, atRoute(450), { highway: 'traffic_signals', 'traffic_signals:direction': 'S' }), // opposite cardinal -> excluded
        makeNode(5, atRoute(600), { highway: 'traffic_signals', 'traffic_signals:direction': 'N' }), // matching cardinal -> included
      ];

      const controls = matchControls(route, nodes, [way]);
      expect(controls.map((c) => ({ kind: c.kind, d: Math.round(c.distanceM) }))).toEqual([
        { kind: 'stop-sign', d: 150 },
        { kind: 'signal', d: 600 },
      ]);
    });

    it('excludes controls on an opposite-direction oneway=yes carriageway within 12 m', () => {
      const route = makeRoute([atRoute(0), atRoute(1000)]);

      // Route carriageway goes north; parallel opposite carriageway is 8 m east with oneway=yes going south.
      const northWay = makeWay(320, [1, 2, 3], [atRoute(0), atRoute(300), atRoute(600)], {
        highway: 'primary',
        oneway: 'yes',
        name: 'El Camino Real',
      });
      const southOppositeWay = makeWay(
        321,
        [10, 11, 12],
        [atRoute(600, 0, 8), atRoute(300, 0, 8), atRoute(0, 0, 8)],
        {
          highway: 'primary',
          oneway: 'yes',
          name: 'El Camino Real',
        },
      );
      // oneway=-1 with geometry north-to-south means legal travel is south-to-north (backward along way).
      const reverseOnewayMatching = makeWay(
        322,
        [20, 21, 22],
        [atRoute(900), atRoute(750), atRoute(650)],
        {
          highway: 'primary',
          oneway: '-1',
          name: 'El Camino Real',
        },
      );

      const nodes = [
        makeNode(2, atRoute(300), { highway: 'traffic_signals' }), // legal northbound -> included
        makeNode(11, atRoute(300, 0, 8), { highway: 'stop' }), // opposite oneway=yes -> excluded
        makeNode(21, atRoute(750), { highway: 'stop' }), // oneway=-1 traveling backward -> included
      ];

      const controls = matchControls(route, nodes, [northWay, southOppositeWay, reverseOnewayMatching]);
      expect(controls.map((c) => ({ kind: c.kind, d: Math.round(c.distanceM) }))).toEqual([
        { kind: 'signal', d: 300 },
        { kind: 'stop-sign', d: 750 },
      ]);
    });
  });

  it('4. merges dual-carriageway signals within 35 m into one control, keeping the strongest kind at the first distance with crossStreet preserved', () => {
    const route = makeRoute([atRoute(0), atRoute(1000)]);

    const mainWay = makeWay(
      400,
      [1, 2, 3, 4, 5, 6],
      [atRoute(0), atRoute(200), atRoute(225), atRoute(500), atRoute(520), atRoute(800)],
      { highway: 'primary', name: 'El Camino Real' },
    );

    const crossWayA = makeWay(401, [20, 3, 21], [atRoute(225, 0, -60), atRoute(225), atRoute(225, 0, 60)], {
      highway: 'secondary',
      name: 'Page Mill Road',
    });
    const crossWayB = makeWay(402, [30, 4, 31], [atRoute(500, 0, -60), atRoute(500), atRoute(500, 0, 60)], {
      highway: 'residential',
      name: 'First Street',
    });

    const nodes = [
      // Cluster 1: two signals at 200 m and 225 m (25 m apart <= 35 m); crossStreet only on the second node.
      makeNode(2, atRoute(200), { highway: 'traffic_signals' }),
      makeNode(3, atRoute(225), { highway: 'traffic_signals' }),
      // Cluster 2: weaker stop-sign at 500 m (with crossStreet) + stronger signal at 520 m -> signal at 500 m with 'First St'.
      makeNode(4, atRoute(500), { highway: 'stop' }),
      makeNode(5, atRoute(520), { highway: 'traffic_signals' }),
    ];

    const controls = matchControls(route, nodes, [mainWay, crossWayA, crossWayB]);
    expect(controls).toHaveLength(2);

    expect(controls[0].kind).toBe('signal');
    expect(controls[0].distanceM).toBeCloseTo(200, 0);
    expect(controls[0].crossStreet).toBe('Page Mill Rd');

    expect(controls[1].kind).toBe('signal');
    expect(controls[1].distanceM).toBeCloseTo(500, 0);
    expect(controls[1].crossStreet).toBe('First St');
  });

  it('5. classifies mid-block crossing signals as pedestrian-signal even when a footway crosses, and as signal when a vehicular way crosses', () => {
    const route = makeRoute([atRoute(0), atRoute(1000)]);

    const mainWay = makeWay(
      500,
      [1, 2, 3, 4, 5],
      [atRoute(0), atRoute(250), atRoute(500), atRoute(750), atRoute(1000)],
      { highway: 'secondary', name: 'Middlefield Road' },
    );
    const footway = makeWay(501, [10, 2, 11], [atRoute(250, 0, -30), atRoute(250), atRoute(250, 0, 30)], {
      highway: 'footway',
    });
    const vehicularCross = makeWay(502, [20, 4, 21], [atRoute(750, 0, -50), atRoute(750), atRoute(750, 0, 50)], {
      highway: 'residential',
      name: 'Lytton Avenue',
    });

    const nodes = [
      makeNode(2, atRoute(250), { highway: 'crossing', crossing: 'traffic_signals' }),
      makeNode(3, atRoute(500), { highway: 'crossing', 'crossing:signals': 'yes' }),
      makeNode(4, atRoute(750), { highway: 'crossing', crossing: 'traffic_signals' }),
    ];

    const controls = matchControls(route, nodes, [mainWay, footway, vehicularCross]);
    expect(controls).toHaveLength(3);

    expect(controls[0]).toMatchObject({ kind: 'pedestrian-signal' });
    expect(controls[0].crossStreet).toBeUndefined();
    expect(controls[0].distanceM).toBeCloseTo(250, 0);

    expect(controls[1]).toMatchObject({ kind: 'pedestrian-signal' });
    expect(controls[1].crossStreet).toBeUndefined();
    expect(controls[1].distanceM).toBeCloseTo(500, 0);

    expect(controls[2]).toMatchObject({ kind: 'signal', crossStreet: 'Lytton Ave' });
    expect(controls[2].distanceM).toBeCloseTo(750, 0);
  });

  it('6. skips controls within 15 m of route start, sorts ascending by distanceM, and extracts shortened crossStreet names', () => {
    const route = makeRoute([atRoute(0), atRoute(1000)]);

    const mainWay = makeWay(
      600,
      [1, 2, 3, 4, 5, 6],
      [atRoute(0), atRoute(10), atRoute(20), atRoute(250), atRoute(600), atRoute(1000)],
      { highway: 'secondary', name: 'Waverley Street' },
    );
    const crossMain = makeWay(601, [10, 4, 11], [atRoute(250, 0, -50), atRoute(250), atRoute(250, 0, 50)], {
      highway: 'primary',
      name: 'North Shoreline Boulevard',
    });
    const crossRef = makeWay(602, [20, 5, 21], [atRoute(600, 0, -50), atRoute(600), atRoute(600, 0, 50)], {
      highway: 'primary',
      ref: 'CA 82',
    });

    // Supply nodes out of order along the route.
    const nodes = [
      makeNode(5, atRoute(600), { highway: 'traffic_signals' }),
      makeNode(2, atRoute(10), { highway: 'stop' }), // < 15 m from start -> skipped
      makeNode(4, atRoute(250), { highway: 'traffic_signals' }),
      makeNode(3, atRoute(20), { highway: 'give_way' }), // >= 15 m -> included
    ];

    const controls = matchControls(route, nodes, [mainWay, crossMain, crossRef]);
    expect(controls.map((c) => Math.round(c.distanceM))).toEqual([20, 250, 600]);
    expect(controls[0].kind).toBe('yield');
    expect(controls[1].crossStreet).toBe('N Shoreline Blvd');
    expect(controls[2].crossStreet).toBe('CA-82');
  });

  it('7. skips motorway sections in Overpass queries and excludes controls on motorway sections', async () => {
    const route = makeRoute([atRoute(0), atRoute(1000), atRoute(2000), atRoute(3000)], {
      roadSections: [
        { startDistanceM: 0, endDistanceM: 1000, kind: 'urban' },
        { startDistanceM: 1000, endDistanceM: 2000, kind: 'motorway' },
        { startDistanceM: 2000, endDistanceM: 3000, kind: 'urban' },
      ],
    });

    const spans = nonMotorwaySpans(route);
    expect(spans).toHaveLength(2);
    expect(spans[0]).toEqual({ start: 0, end: 1000 });
    expect(spans[1].start).toBe(2000);
    expect(spans[1].end).toBeCloseTo(3000, 3);

    const wayUrban1 = makeWay(700, [1, 2, 3], [atRoute(0), atRoute(400), atRoute(1000)], {
      highway: 'secondary',
      name: 'Urban Start St',
    });
    const wayMotorway = makeWay(701, [3, 4, 5], [atRoute(1000), atRoute(1500), atRoute(2000)], {
      highway: 'motorway',
      ref: 'I 280',
    });
    const wayUrban2 = makeWay(702, [5, 6, 7], [atRoute(2000), atRoute(2500), atRoute(3000)], {
      highway: 'secondary',
      name: 'Urban End St',
    });

    const resp: OverpassResponse = {
      elements: [
        makeNode(2, atRoute(400), { highway: 'stop' }),
        // Even if Overpass returns a node inside the motorway section, matchControls skips it.
        makeNode(4, atRoute(1500), { highway: 'traffic_signals' }),
        makeNode(6, atRoute(2500), { highway: 'traffic_signals' }),
        wayUrban1,
        wayMotorway,
        wayUrban2,
      ],
    };

    const fetcher = vi.fn<OverpassFetcher>(async () => resp);
    const warning = await addTrafficControls([route], { fetcher });
    expect(warning).toBeUndefined();
    // Both non-motorway pieces ([0, 1000] and [2000, 3000]) are packed into one Overpass call, skipping the motorway span.
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [query] = fetcher.mock.calls[0];
    expect(query.match(/node\(around:/g)).toHaveLength(2);
    expect(query).not.toContain(atRoute(1500).lat.toFixed(5));

    expect(route.trafficControls?.map((c) => ({ kind: c.kind, d: Math.round(c.distanceM) }))).toEqual([
      { kind: 'stop-sign', d: 400 },
      { kind: 'signal', d: 2500 },
    ]);

    // Pure motorway route does not call Overpass at all and gets [].
    const motorwayOnly = makeRoute([atRoute(0), atRoute(5000)], {
      roadSections: [{ startDistanceM: 0, endDistanceM: 5000, kind: 'motorway' }],
    });
    fetcher.mockClear();
    const w2 = await addTrafficControls([motorwayOnly], { fetcher });
    expect(w2).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(motorwayOnly.trafficControls).toEqual([]);
  });

  describe('8. caps and deadline handling', () => {
    it('sets trafficControls = undefined and returns ONE warning when > 250 km non-motorway cap is exceeded', async () => {
      // Build a straight 100 km route (1 simplified chunk <= 6 calls) and pass 3 copies:
      // 1st & 2nd fit (200 km <= 250 km), 3rd exceeds 250 km (300 km > 250 km) and is skipped.
      const coords = [atRoute(0), atRoute(100_000)];
      const r1 = makeRoute(coords, { id: 'r1' });
      const r2 = makeRoute(coords, { id: 'r2' });
      const r3 = makeRoute(coords, { id: 'r3' });

      const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [] }));
      const warning = await addTrafficControls([r1, r2, r3], { fetcher });

      expect(warning).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(r1.trafficControls).toEqual([]);
      expect(r2.trafficControls).toEqual([]);
      expect(r3.trafficControls).toBeUndefined();

      // A single > 250 km route is skipped before any Overpass fetch.
      resetTrafficControlsState();
      const hugeCoords = [atRoute(0), atRoute(260_000)];
      const huge = makeRoute(hugeCoords, { id: 'huge' });
      fetcher.mockClear();
      const wHuge = await addTrafficControls([huge], { fetcher });
      expect(wHuge).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(huge.trafficControls).toBeUndefined();
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('sets trafficControls = undefined and returns ONE warning when > 6 Overpass calls cap is exceeded', async () => {
      // 140 km route (< 250 km cap) with zigzags > 8 m every 14 km so simplifyPolyline keeps all vertices -> 10 chunks (> 6).
      const coords = Array.from({ length: 11 }, (_, i) => atRoute(i * 14_000, 0, i % 2 === 0 ? 0 : 50));
      const route = makeRoute(coords, { id: 'many-chunks' });
      expect(route.lengthM).toBeLessThan(250_000);

      const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [] }));
      const warning = await addTrafficControls([route], { fetcher });

      expect(warning).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(route.trafficControls).toBeUndefined();
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('sets trafficControls = undefined and returns ONE warning on fetcher failure or deadline timeout', async () => {
      const r1 = makeRoute([atRoute(0), atRoute(500)], { id: 'fail-route' });
      const failingFetcher: OverpassFetcher = async () => {
        throw new Error('Overpass exploded');
      };

      const wFail = await addTrafficControls([r1], { fetcher: failingFetcher });
      expect(wFail).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(r1.trafficControls).toBeUndefined();

      // Deadline timeout
      resetTrafficControlsState();
      const r2 = makeRoute([atRoute(0), atRoute(800)], { id: 'timeout-route' });
      const slowFetcher: OverpassFetcher = (_query, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });

      const wTimeout = await addTrafficControls([r2], { fetcher: slowFetcher, deadlineMs: 10 });
      expect(wTimeout).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(r2.trafficControls).toBeUndefined();
    });
  });

  describe('9. HTTP 429 and 504 circuit breaker', () => {
    it('falls back from primary to mirror on HTTP 429', async () => {
      const route = makeRoute([atRoute(0), atRoute(600)]);
      const way = makeWay(900, [1, 2, 3], [atRoute(0), atRoute(300), atRoute(600)], {
        highway: 'secondary',
        name: 'Alma Street',
      });
      const node = makeNode(2, atRoute(300), { highway: 'stop' });

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonResponse({ error: 'rate limited' }, 429))
        .mockResolvedValueOnce(jsonResponse({ elements: [node, way] }, 200));

      const warning = await addTrafficControls([route]);
      expect(warning).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(String(fetchSpy.mock.calls[0][0])).toContain('overpass-api.de');
      expect(String(fetchSpy.mock.calls[1][0])).toContain('overpass.private.coffee');
      expect(route.trafficControls).toHaveLength(1);
      expect(route.trafficControls![0].kind).toBe('stop-sign');
    });

    it('trips the breaker when both primary and mirror return 429 so a subsequent call does not hit fetch', async () => {
      const route1 = makeRoute([atRoute(0), atRoute(600)], { id: 'r1' });
      const route2 = makeRoute([atRoute(1000), atRoute(1600)], { id: 'r2' });

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonResponse({}, 429))
        .mockResolvedValueOnce(jsonResponse({}, 429));

      const w1 = await addTrafficControls([route1]);
      expect(w1).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(route1.trafficControls).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // Subsequent call must not invoke fetch at all while both endpoints are in cooldown.
      const w2 = await addTrafficControls([route2]);
      expect(w2).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(route2.trafficControls).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('trips the breaker on HTTP 504 on both endpoints so a subsequent call does not hit fetch', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('Gateway Timeout', { status: 504 }))
        .mockResolvedValueOnce(new Response('Gateway Timeout', { status: 504 }));

      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/504/);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // Subsequent call short-circuits without calling fetch.
      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/cool-down/i);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('trips the breaker on HTTP 502 and unreachable errors so a subsequent call does not hit fetch', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('At capacity', { status: 502 }))
        .mockRejectedValueOnce(new TypeError('fetch failed'));

      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/unreachable/);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/cool-down/i);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('10. 7-day chunk cache and applyControlStopsToManeuvers', () => {
    it('reuses cached chunks for shared/repeated route geometry within 7 days and expires after 7 days', async () => {
      let nowMs = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

      const pMid = atRoute(300);
      const way = makeWay(1000, [1, 2, 3], [atRoute(0), pMid, atRoute(600)], {
        highway: 'secondary',
        name: 'Main Street',
      });
      const node = makeNode(2, pMid, { highway: 'stop' });

      const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [node, way] }));

      const routeA = makeRoute([atRoute(0), atRoute(600)], { id: 'a' });
      // Slight 2 m jitter snaps to the same ~11 m cache key (1e-4 deg).
      const routeB = makeRoute([atRoute(0, 0, 2), atRoute(600, 0, 2)], { id: 'b' });

      const w1 = await addTrafficControls([routeA, routeB], { fetcher });
      expect(w1).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(routeA.trafficControls).toHaveLength(1);
      expect(routeB.trafficControls).toHaveLength(1);

      // 6 days later: still cached.
      nowMs += 6 * 24 * 3600 * 1000;
      const routeC = makeRoute([atRoute(0), atRoute(600)], { id: 'c' });
      const w2 = await addTrafficControls([routeC], { fetcher });
      expect(w2).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(routeC.trafficControls).toHaveLength(1);

      // Past 7 days: expired, must re-query Overpass.
      nowMs += 2 * 24 * 3600 * 1000;
      const routeD = makeRoute([atRoute(0), atRoute(600)], { id: 'd' });
      const w3 = await addTrafficControls([routeD], { fetcher });
      expect(w3).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(routeD.trafficControls).toHaveLength(1);
    });

    it('applyControlStopsToManeuvers sets likelyStop=true on turn maneuvers within 30 m of stop-sign/all-way-stop without flipping true->false', () => {
      const route = makeRoute([atRoute(0), atRoute(1000)], {
        maneuvers: [
          { distanceM: 120, type: 'turn-left', instruction: 'Turn left', likelyStop: false }, // within 30m of stop-sign (100m) -> true
          { distanceM: 225, type: 'keep-right', instruction: 'Keep right', likelyStop: false }, // within 30m of all-way-stop (200m) -> true
          { distanceM: 310, type: 'straight', instruction: 'Continue', likelyStop: false }, // not a turn maneuver -> stays false
          { distanceM: 440, type: 'turn-right', instruction: 'Turn right', likelyStop: false }, // 40m from stop-sign (400m) -> stays false
          { distanceM: 510, type: 'turn-left', instruction: 'Turn left', likelyStop: false }, // near signal (500m), not stop sign -> stays false
          { distanceM: 610, type: 'turn-right', instruction: 'Turn right', likelyStop: false }, // near yield (600m) -> stays false
          { distanceM: 800, type: 'turn-left', instruction: 'Turn left', likelyStop: true }, // no nearby control -> stays true
        ],
      });
      route.trafficControls = [
        { ...atRoute(100), distanceM: 100, kind: 'stop-sign' },
        { ...atRoute(200), distanceM: 200, kind: 'all-way-stop' },
        { ...atRoute(300), distanceM: 300, kind: 'stop-sign' },
        { ...atRoute(400), distanceM: 400, kind: 'stop-sign' },
        { ...atRoute(500), distanceM: 500, kind: 'signal' },
        { ...atRoute(600), distanceM: 600, kind: 'yield' },
      ];

      applyControlStopsToManeuvers(route);

      expect(route.maneuvers.map((m) => m.likelyStop)).toEqual([
        true,
        true,
        false,
        false,
        false,
        false,
        true,
      ]);
    });
  });
});
