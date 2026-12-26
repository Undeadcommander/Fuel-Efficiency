import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destination, withCumulativeDistance } from '../../src/shared/geo';
import type { LatLng, Maneuver, RoadSection, RouteCandidate } from '../../src/shared/types';
import { UpstreamError } from './routingShared';
import {
  addTrafficControls,
  controlOsmFeatures,
  controlTurnOnRedSources,
  applyControlStopsToManeuvers,
  buildOverpassQuery,
  defaultOverpassFetcher,
  earlySplitDelayMs,
  isOverpassBreakerEvent,
  matchControls,
  nonMotorwaySpans,
  OVERPASS_ENDPOINTS,
  overpassEndpointStatus,
  parseOverpassResponse,
  queryableSpans,
  resetTrafficControlsState,
  TRAFFIC_CONTROLS_PARTIAL_WARNING,
  TRAFFIC_CONTROLS_SKIPPED_WARNING,
  TRAFFIC_CONTROLS_WARNING,
  trafficControlsCacheStats,
  type OverpassElement,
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

/** No real network in tests: any un-mocked fetch fails loudly (and counts as "unreachable"). */
function guardNetwork() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new TypeError('network disabled in tests');
  });
}

describe('trafficControls', () => {
  beforeEach(() => {
    resetTrafficControlsState();
    guardNetwork();
  });

  afterEach(() => {
    resetTrafficControlsState(); // aborts background warming / hedges before mocks are restored
    vi.useRealTimers();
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

  describe('2b. turning intersection: the approach road is the route road', () => {
    // North on Oak Street (ends at the corner node), then turn east onto Main Avenue (runs through the corner).
    const corner = atRoute(300);
    const route = makeRoute([atRoute(0), corner, destination(corner, 90, 300)]);
    const oak = makeWay(300, [1, 2], [atRoute(0), corner], { highway: 'residential', name: 'Oak Street' });
    const mainAve = (id = 301) =>
      makeWay(id, [3, 2, 4], [destination(corner, 270, 300), corner, destination(corner, 90, 300)], { highway: 'primary', name: 'Main Avenue' });

    it('keeps a direction=N stop sign (stop for the northbound approach) when the route then turns east', () => {
      const node = makeNode(2, corner, { highway: 'stop', direction: 'N' });
      const controls = matchControls(route, [node], [oak, mainAve()]);
      expect(controls).toHaveLength(1);
      expect(controls[0].kind).toBe('stop-sign');
      expect(controls[0].crossStreet).toBe('Main Ave');
    });

    it('describes a signal with the approach road as the route road and the other road as the cross road', () => {
      const node = makeNode(2, corner, { highway: 'traffic_signals' });
      const controls = matchControls(route, [node], [oak, mainAve()]);
      expect(controls).toHaveLength(1);
      const f = controlOsmFeatures.get(controls[0]);
      expect(f?.routeHighway).toBe('residential');
      expect(f?.crossHighway).toBe('primary');
    });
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

  it('4. merges dual-carriageway signals within 35 m into one control, keeping the strongest kind at its own distance with crossStreet preserved', () => {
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
      // Cluster 2: weaker stop-sign at 500 m (with crossStreet; direction=N ties it to the northbound route)
      // + stronger signal at 520 m -> the signal's own position and distance (520 m) with 'First St'.
      makeNode(4, atRoute(500), { highway: 'stop', direction: 'N' }),
      makeNode(5, atRoute(520), { highway: 'traffic_signals' }),
    ];

    const controls = matchControls(route, nodes, [mainWay, crossWayA, crossWayB]);
    expect(controls).toHaveLength(2);

    expect(controls[0].kind).toBe('signal');
    expect(controls[0].distanceM).toBeCloseTo(200, 0);
    expect(controls[0].crossStreet).toBe('Page Mill Rd');

    expect(controls[1].kind).toBe('signal');
    expect(controls[1].distanceM).toBeCloseTo(520, 0);
    expect(controls[1].lat).toBeCloseTo(atRoute(520).lat, 6);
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
    expect(query.match(/\(around:/g)).toHaveLength(8); // 4 pre-filtered selectors × 2 non-motorway pieces
    // Tag filter first, so Overpass scans control nodes only and skips unmarked crosswalks.
    expect(query).toContain('node["highway"="traffic_signals"](around:43,');
    expect(query).toContain('node["highway"~"^(stop|give_way)$"](around:25,');
    expect(query).toContain('node["highway"="crossing"]["crossing"="traffic_signals"](around:25,');
    expect(query).toContain('node["highway"="crossing"]["crossing:signals"="yes"](around:25,');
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

  // -------------------------------------------------------------------------
  // Shared helpers for the fix regression tests below
  // -------------------------------------------------------------------------

  /** Straight-north route with a zigzag every `stepM` (50 m sideways) so simplification keeps every vertex. */
  function zigzagRoute(n: number, stepM: number, opts: { id?: string; originShiftM?: number } = {}): RouteCandidate {
    const shift = opts.originShiftM ?? 0;
    const coords = Array.from({ length: n }, (_, i) => atRoute(i * stepM, 0, (i % 2 ? 50 : 0) + shift));
    return makeRoute(coords, { id: opts.id });
  }

  /** A stop sign on its own north-south way at `d` m (single parent way: unambiguous). */
  function stopOnRoute(d: number, wayId = 9000, nodeId = 9001): OverpassResponse {
    return {
      elements: [
        makeNode(nodeId, atRoute(d), { highway: 'stop' }),
        makeWay(wayId, [nodeId - 1, nodeId, nodeId + 1], [atRoute(d - 100), atRoute(d), atRoute(d + 100)], {
          highway: 'residential',
          name: 'Test St',
        }),
      ],
    };
  }

  /** A signal at `d` m on a primary north-south way, with a residential cross street. */
  function rightTurnLight(d: number): OverpassResponse {
    return {
      elements: [
        makeNode(7001, atRoute(d), { highway: 'traffic_signals' }),
        makeWay(7100, [7000, 7001, 7002], [atRoute(d - 200), atRoute(d), atRoute(d + 200)], { highway: 'primary', name: 'Main St' }),
        makeWay(7200, [7003, 7001, 7004], [atRoute(d, 0, -60), atRoute(d), atRoute(d, 0, 60)], { highway: 'residential', name: 'Cross St' }),
      ],
    };
  }

  /** A 600 m northbound route (Palo Alto) that turns right at 300 m. */
  function rightTurnRoute(id: string): RouteCandidate {
    return makeRoute([atRoute(0), atRoute(600)], { id, maneuvers: [{ distanceM: 300, type: 'turn-right', instruction: 'Turn right', likelyStop: false }] });
  }

  function useClock() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: 1_800_000_000_000 });
  }

  /** Advances fake time until `p` settles; returns the result and the fake elapsed time. */
  async function timed<T>(p: Promise<T>, stepMs = 25): Promise<{ value: T; elapsedMs: number }> {
    const start = Date.now();
    let done = false;
    let value!: T;
    p.then((v) => {
      done = true;
      value = v;
    });
    for (let i = 0; i < 4_000 && !done; i++) await vi.advanceTimersByTimeAsync(stepMs);
    if (!done) throw new Error('did not settle');
    return { value, elapsedMs: Date.now() - start };
  }

  type Answer = { delayMs: number; body?: unknown; status?: number; text?: string } | 'hang' | 'dns-fail';

  /** Mocks global fetch for Overpass hosts with fake-timer delays; returns per-host call counts. */
  function mockOverpass(answer: (host: string, n: number) => Answer) {
    const counts: Record<string, number> = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const host = new URL(String(input)).hostname;
      counts[host] = (counts[host] ?? 0) + 1;
      const a = answer(host, counts[host]);
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
        signal?.addEventListener('abort', onAbort, { once: true });
        if (a === 'hang') return;
        if (a === 'dns-fail') return reject(new TypeError('fetch failed (getaddrinfo ENOTFOUND)'));
        setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve(
            a.text !== undefined
              ? new Response(a.text, { status: a.status ?? 200 })
              : jsonResponse(a.body ?? { elements: [] }, a.status ?? 200),
          );
        }, a.delayMs);
      });
    });
    return counts;
  }

  const total = (counts: Record<string, number>) => Object.values(counts).reduce((s, n) => s + n, 0);
  const latency: Record<string, number> = {};

  // -------------------------------------------------------------------------
  // Item 1: remark runtime errors and HTML-200 pages are upstream failures
  // -------------------------------------------------------------------------

  describe('fix 1: remark / HTML 200 are failures, never cached', () => {
    it('fails over when the primary answers 200 with partial elements and a timed-out remark; one heavy query is a strike, not an outage', async () => {
      const node = makeNode(1, atRoute(300), { highway: 'stop' });
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonResponse({ elements: [node], remark: 'runtime error: Query timed out in "query" at line 3 after 8 seconds.' }))
        .mockResolvedValueOnce(jsonResponse({ elements: [] }));
      const body = await defaultOverpassFetcher('[out:json];out;');
      expect(body.elements).toEqual([]);
      expect(String(spy.mock.calls[0][0])).toContain('overpass.openstreetmap.fr');
      expect(String(spy.mock.calls[1][0])).toContain('overpass-api.de'); // raced from t=0 on a cold start
      // A timed-out remark says as much about the query as about the endpoint: a strike, the endpoint stays usable.
      expect(overpassEndpointStatus().map((e) => e.blocked)).toEqual([false, false, false]);
      expect(overpassEndpointStatus()[0].slowStrikes).toBe(1);
    });

    it('two timed-out remarks in a row do open that endpoint’s breaker', async () => {
      const remark = 'runtime error: Query timed out in "query" at line 3 after 8 seconds.';
      // Only .fr answers (with a remark); the other two fail DNS and open at once.
      mockOverpass((host) => (host === 'overpass.openstreetmap.fr' ? { delayMs: 0, body: { elements: [], remark } } : 'dns-fail'));
      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/could not finish/);
      expect(overpassEndpointStatus().map((e) => e.blocked)).toEqual([false, true, true]);
      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/could not finish/);
      expect(overpassEndpointStatus()[0].blocked).toBe(true);
    });

    it('treats an HTML page served with HTTP 200 as a failure and opens that endpoint breaker', async () => {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('<html><body>The server is probably too busy</body></html>', { status: 200 }))
        .mockResolvedValueOnce(jsonResponse({ elements: [] }));
      await defaultOverpassFetcher('[out:json];out;');
      expect(overpassEndpointStatus()[0].blocked).toBe(true);
      expect(overpassEndpointStatus()[1].blocked).toBe(false);
    });

    it('does not cache a remark (out of memory) result even from a custom fetcher, and refetches next time', async () => {
      const route = makeRoute([atRoute(0), atRoute(600)]);
      const fetcher = vi.fn<OverpassFetcher>(async () => ({
        ...stopOnRoute(300),
        remark: 'runtime error: Query run out of memory using about 2048 MB of RAM.',
      }));
      expect(await addTrafficControls([route], { fetcher })).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(route.trafficControls).toBeUndefined();
      expect(trafficControlsCacheStats().entries).toBe(0);
      // Out of memory may mean the query was too heavy: it was split in two halves and retried (they failed too).
      expect(fetcher).toHaveBeenCalledTimes(3);
      await addTrafficControls([makeRoute([atRoute(0), atRoute(600)])], { fetcher });
      expect(fetcher).toHaveBeenCalledTimes(6);
    });
  });

  // -------------------------------------------------------------------------
  // Item 2: malformed data never fails the request and is never cached
  // -------------------------------------------------------------------------

  describe('fix 2: sanitizing and per-candidate isolation', () => {
    it('drops null geometry entries, non-object tags, non-finite coordinates and bad ids without throwing', () => {
      const good = stopOnRoute(300);
      const parsed = parseOverpassResponse({
        elements: [
          null,
          'junk',
          { type: 'node', id: 'x', lat: 1, lon: 2, tags: { highway: 'stop' } },
          { type: 'node', id: 5, lat: Number.NaN, lon: 2, tags: { highway: 'stop' } },
          { type: 'node', id: 6, lat: 37.44, lon: -122.14, tags: 'highway=stop' },
          { type: 'node', id: 7, lat: 37.44, lon: -122.14, tags: ['highway', 'stop'] },
          { type: 'way', id: 8, nodes: [1, 2], geometry: [null, null], tags: { highway: 'residential' } },
          { type: 'way', id: 9, nodes: [1, 9001, 3], geometry: null, tags: { highway: 'residential' } },
          { type: 'way', id: 10, geometry: [{ lat: 'a', lon: 1 }], tags: { highway: 'residential' } },
          ...good.elements!,
          {
            type: 'way',
            id: 11,
            nodes: [9000, 9001, null],
            geometry: [{ lat: atRoute(250).lat, lon: atRoute(250).lng }, null, { lat: atRoute(350).lat, lon: atRoute(350).lng }],
            tags: { highway: 'residential' },
          },
        ],
      });
      expect(parsed.nodes.map((n) => n.id)).toEqual([9001]);
      expect(parsed.ways.map((w) => w.id).sort((a, b) => a - b)).toEqual([11, 9000]);
      // Way 11 lost a null geometry entry and has a null node id, so ids no longer align: kept without `nodes`.
      expect(parsed.ways.find((w) => w.id === 11)?.nodes).toBeUndefined();
      const route = makeRoute([atRoute(0), atRoute(600)]);
      expect(matchControls(route, parsed.nodes, parsed.ways)).toHaveLength(1);
    });

    it('a systematic throw while matching one candidate leaves only that candidate unknown, warns, and evicts the data', async () => {
      const ok = makeRoute([atRoute(0), atRoute(600)], { id: 'ok', maneuvers: [] });
      const broken = makeRoute([atRoute(0), atRoute(600)], { id: 'broken' });
      // Planning reads roadSections normally; once the data is in, iterating them throws (every node fails to match).
      let armed = false;
      broken.roadSections = new Proxy(broken.roadSections, {
        get(target, prop, receiver) {
          if (armed && prop === Symbol.iterator) throw new Error('corrupt road sections');
          return Reflect.get(target, prop, receiver);
        },
      });
      const fetcher = vi.fn<OverpassFetcher>(async () => {
        armed = true;
        return stopOnRoute(300);
      });
      const warning = await addTrafficControls([ok, broken], { fetcher });
      // One candidate still has its controls, so the warning must not claim the whole route failed.
      expect(warning).toBe(TRAFFIC_CONTROLS_PARTIAL_WARNING);
      expect(ok.trafficControls).toHaveLength(1);
      expect(broken.trafficControls).toBeUndefined();
      expect(trafficControlsCacheStats().entries).toBe(0);
    });

    it('a systematic matching throw evicts only that candidate’s chunks, never another candidate’s cached data', async () => {
      // Far apart, so they never share a chunk.
      const ok = makeRoute([atRoute(3000, 90), atRoute(3600, 90)], { id: 'ok', maneuvers: [] });
      const fetcher = vi.fn<OverpassFetcher>(async () => stopOnRoute(300));
      await addTrafficControls([ok], { fetcher });
      expect(trafficControlsCacheStats().entries).toBe(1);
      const broken = makeRoute([atRoute(0), atRoute(600)], { id: 'broken' });
      let armed = false;
      broken.roadSections = new Proxy(broken.roadSections, {
        get(target, prop, receiver) {
          if (armed && prop === Symbol.iterator) throw new Error('corrupt road sections');
          return Reflect.get(target, prop, receiver);
        },
      });
      fetcher.mockImplementation(async () => {
        armed = true;
        return stopOnRoute(300);
      });
      const ok2 = makeRoute([atRoute(3000, 90), atRoute(3600, 90)], { id: 'ok2', maneuvers: [] });
      await addTrafficControls([ok2, broken], { fetcher });
      expect(broken.trafficControls).toBeUndefined();
      expect(ok2.trafficControls).toEqual([]);
      // ok's chunk (cached by the first request) survives; broken's fresh chunk is evicted.
      expect(trafficControlsCacheStats().entries).toBe(1);
    });

    it('a throw in the likely-stop hints (applyControlStopsToManeuvers) keeps the matched controls', async () => {
      const ok = makeRoute([atRoute(0), atRoute(600)], { id: 'ok', maneuvers: [] });
      const broken = makeRoute([atRoute(0), atRoute(600)], { id: 'broken' });
      (broken as unknown as { maneuvers: unknown }).maneuvers = null; // applyControlStopsToManeuvers will throw
      const fetcher = vi.fn<OverpassFetcher>(async () => stopOnRoute(300));
      expect(await addTrafficControls([ok, broken], { fetcher })).toBeUndefined();
      expect(ok.trafficControls).toHaveLength(1);
      expect(broken.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);
    });

    it('one malformed control is skipped and the rest are kept; when most fail the matcher reports it', () => {
      const good = stopOnRoute(300);
      const nodes = good.elements!.filter((e): e is OverpassNode => e.type === 'node');
      const ways = good.elements!.filter((e): e is OverpassWay => e.type === 'way');
      const poison = { type: 'node', id: 4242, lat: atRoute(450).lat, lon: atRoute(450).lng } as OverpassNode;
      Object.defineProperty(poison, 'tags', {
        get() {
          throw new Error('bad tags');
        },
      });
      const route = makeRoute([atRoute(0), atRoute(600)]);
      expect(matchControls(route, [...nodes, makeNode(1, atRoute(100), { highway: 'stop' }), poison], ways)).toHaveLength(1);
      expect(() => matchControls(route, [poison], ways)).toThrow(/bad tags/);
    });
  });

  // -------------------------------------------------------------------------
  // Item 3: deduplicated corridor, concurrency, hedging, breaker on hangs
  // -------------------------------------------------------------------------

  /** Five alternatives along the same 8 km road, each with its own 600 m detour 300 m to the east. */
  function similarCandidates(): RouteCandidate[] {
    return [0, 1, 2, 3, 4].map((k) => {
      const a = 1_000 + k * 1_400;
      return makeRoute([atRoute(0), atRoute(a), atRoute(a, 0, 300), atRoute(a + 600, 0, 300), atRoute(a + 600), atRoute(8_000)], {
        id: `alt${k}`,
      });
    });
  }

  describe('fix 3: one corridor for all candidates, fetched concurrently', () => {
    it('5 similar candidates cost one Overpass call, and a reordered repeat costs none', async () => {
      const fetcher = vi.fn<OverpassFetcher>(async () => stopOnRoute(500));
      const first = similarCandidates();
      expect(await addTrafficControls(first, { fetcher })).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(1);
      for (const c of first) expect(c.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);

      const again = similarCandidates().reverse();
      expect(await addTrafficControls(again, { fetcher })).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(1);
      for (const c of again) expect(c.trafficControls).toHaveLength(1);
    });

    it('latency with a mocked 2 s/call upstream: 1 candidate vs 5 candidates', async () => {
      useClock();
      const counts1 = mockOverpass(() => ({ delayMs: 2_000, body: stopOnRoute(500) }));
      const one = await timed(addTrafficControls([makeRoute([atRoute(0), atRoute(10_000)])]));
      expect(one.value).toBeUndefined();
      latency['healthy, 1 candidate'] = one.elapsedMs;
      expect(total(counts1)).toBe(2); // cold start: latency unknown, so two endpoints race from t=0

      // Warm: the winner's latency (2 s) is known and not slow, so only one endpoint is asked.
      const warm = await timed(addTrafficControls([makeRoute([atRoute(20_000), atRoute(30_000)])]));
      expect(warm.value).toBeUndefined();
      expect(total(counts1)).toBe(3);
      expect(warm.elapsedMs).toBeLessThanOrEqual(2_100);

      resetTrafficControlsState();
      const counts5 = mockOverpass(() => ({ delayMs: 2_000, body: stopOnRoute(500) }));
      const five = similarCandidates();
      const res5 = await timed(addTrafficControls(five));
      expect(res5.value).toBeUndefined();
      latency['healthy, 5 candidates'] = res5.elapsedMs;
      expect(total(counts5)).toBe(2); // one shared corridor chunk, raced on a cold start
      expect(five.every((c) => c.trafficControls?.length === 1)).toBe(true);

      expect(one.elapsedMs).toBeLessThanOrEqual(2_100);
      expect(res5.elapsedMs).toBeLessThanOrEqual(2_100);
    });

    it('Q2: more chunks than endpoints fan out 1:1 (no cold-start race doubling the calls)', async () => {
      useClock();
      const counts = mockOverpass(() => ({ delayMs: 1_500, body: { elements: [] } }));
      const route = zigzagRoute(380, 60, { id: 'fan' });
      const res = await timed(addTrafficControls([route]));
      expect(res.value).toBeUndefined();
      expect(route.trafficControls).toEqual([]);
      expect(total(counts)).toBe(5); // one call per chunk (was up to 10 with every chunk racing two endpoints)
      expect(Object.keys(counts).length).toBe(3);
      expect(res.elapsedMs).toBeLessThanOrEqual(2_600); // 3 at t=0, 2 more after the 1 s per-endpoint pacing
    });

    it('Q2: a single chunk on a cold start still races two endpoints', async () => {
      useClock();
      const counts = mockOverpass(() => ({ delayMs: 500, body: { elements: [] } }));
      await timed(addTrafficControls([makeRoute([atRoute(0), atRoute(1_000)], { id: 'solo' })]));
      expect(total(counts)).toBe(2);
    });

    it('fetches many chunks concurrently across endpoints (5 chunks x 2 s finish in ~4 s, not 10+ s)', async () => {
      useClock();
      const counts = mockOverpass(() => ({ delayMs: 2_000, body: { elements: [] } }));
      const route = zigzagRoute(380, 60, { id: 'zig' });
      const res = await timed(addTrafficControls([route]));
      latency['healthy, 1 candidate needing 5 calls'] = res.elapsedMs;
      expect(res.value).toBeUndefined();
      expect(route.trafficControls).toEqual([]);
      expect(total(counts)).toBeGreaterThanOrEqual(5);
      expect(total(counts)).toBeLessThanOrEqual(10); // at most two endpoints per chunk on a cold start
      expect(Object.keys(counts).length).toBe(3); // spread over all three endpoints
      expect(res.elapsedMs).toBeLessThanOrEqual(4_100);
    });

    it('a hung primary costs nothing on a cold start (raced), then a healthy mirror answers the next request alone', async () => {
      useClock();
      const counts = mockOverpass((host) => (host === 'overpass-api.de' ? 'hang' : { delayMs: 2_000, body: stopOnRoute(500) }));
      const r1 = makeRoute([atRoute(0), atRoute(1_000)], { id: 'h1' });
      const first = await timed(addTrafficControls([r1]));
      latency['hung primary, 1st request'] = first.elapsedMs;
      expect(first.value).toBeUndefined();
      expect(r1.trafficControls).toHaveLength(1);
      expect(first.elapsedMs).toBeLessThanOrEqual(2_100); // raced from t=0: the 2 s mirror wins

      const r2 = makeRoute([atRoute(5_000), atRoute(6_000)], { id: 'h2' });
      const second = await timed(addTrafficControls([r2]));
      latency['hung primary, next request'] = second.elapsedMs;
      expect(second.elapsedMs).toBeLessThanOrEqual(2_100);
      expect(counts['overpass-api.de']).toBe(1); // the known-good mirror goes first and alone
    });

    it('live pattern (de hangs, private.coffee DNS-fails, .fr ~4 s): every request gets its lights in ~4 s; repeated slow cancellations open the hung endpoint only', async () => {
      useClock();
      const counts = mockOverpass((host) =>
        host === 'overpass-api.de' ? 'hang' : host === 'overpass.private.coffee' ? 'dns-fail' : { delayMs: 4_000, body: stopOnRoute(500) },
      );
      const results: number[] = [];
      for (let i = 0; i < 4; i++) {
        const r = makeRoute([atRoute(i * 5_000), atRoute(i * 5_000 + 1_000)], { id: `live-${i}` });
        const res = await timed(addTrafficControls([r]));
        results.push(res.elapsedMs);
        expect(res.value).toBeUndefined();
        expect(r.trafficControls).toBeDefined(); // Overpass answered in time (no "could not be loaded" warning)
        await vi.advanceTimersByTimeAsync(1_000);
      }
      latency['live pattern, 4 requests (max)'] = Math.max(...results);
      expect(Math.max(...results)).toBeLessThanOrEqual(4_100); // was 5 s deadline + no lights before the fix
      const byHost = (h: string) => overpassEndpointStatus().find((e) => e.url.includes(h))!;
      const de = byHost('overpass-api.de');
      const coffee = byHost('overpass.private.coffee');
      const fr = byHost('overpass.openstreetmap.fr');
      expect(de.state).not.toBe('closed'); // two slow cancellations in a row opened it (10 s, now half-open)
      expect(de.failures).toBe(1);
      expect(coffee.state).not.toBe('closed'); // DNS failures
      expect(fr.state).toBe('closed');
      expect(fr.ewmaMs).toBeGreaterThanOrEqual(3_900);
      // The hung endpoint stopped receiving calls once its breaker opened: 2 raced calls, plus at most 2 early halves
      // (.fr takes 4 s here, so the first requests' chunks were silent for 3 s).
      expect(counts['overpass-api.de']).toBeLessThanOrEqual(4);
      expect(total(counts)).toBeLessThanOrEqual(4 + 4 * 3 + 2); // 4 requests: original + 2 halves each, plus the raced/probe calls
      // DNS failure at t=0 opens it for 10 s; one half-open probe at ~10 s fails again and doubles the cool-down.
      expect(counts['overpass.private.coffee']).toBe(2);
      expect(coffee.failures).toBe(2);
    });

    it('A1: one failure per endpoint no longer blacks out Overpass for 60 s; a half-open probe recovers after ~10 s', async () => {
      useClock();
      let frCalls = 0;
      const counts = mockOverpass((host) => {
        if (host === 'overpass-api.de') return { delayMs: 300, status: 502, text: 'Bad Gateway' };
        if (host === 'overpass.private.coffee') return 'dns-fail';
        return ++frCalls === 1 ? { delayMs: 300, status: 504, text: 'busy' } : { delayMs: 800, body: stopOnRoute(500) };
      });
      const r1 = makeRoute([atRoute(0), atRoute(1_000)], { id: 'b1' });
      expect((await timed(addTrafficControls([r1]))).value).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(overpassEndpointStatus().every((e) => e.blocked)).toBe(true);

      await vi.advanceTimersByTimeAsync(10_500); // the old breaker kept every endpoint shut for 60 s
      expect(overpassEndpointStatus().map((e) => e.state)).toEqual(['half-open', 'half-open', 'half-open']);
      const r2 = makeRoute([atRoute(0), atRoute(1_000)], { id: 'b2' });
      const second = await timed(addTrafficControls([r2]));
      expect(second.value).toBeUndefined();
      expect(r2.trafficControls).toHaveLength(1);
      expect(overpassEndpointStatus()[0].state).toBe('closed'); // the .fr probe succeeded
      expect(counts['overpass.openstreetmap.fr']).toBe(2);
    });

    it('A1: losing a race quickly is our own cancellation and never counts against the endpoint', async () => {
      useClock();
      mockOverpass((host) => (host === 'overpass-api.de' ? { delayMs: 1_500, body: { elements: [] } } : { delayMs: 500, body: { elements: [] } }));
      await timed(addTrafficControls([makeRoute([atRoute(0), atRoute(1_000)], { id: 'c1' })]));
      const de = overpassEndpointStatus().find((e) => e.url.includes('overpass-api.de'))!;
      expect(de.state).toBe('closed');
      expect(de.slowStrikes).toBe(0);
      expect(de.ewmaMs).toBeUndefined(); // cancelled after 0.5 s: no latency information
    });

    it('A3 (guard): returns as soon as Overpass has answered when Mapillary is quick', async () => {
      useClock();
      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(stopOnRoute(300)), 300));
      const mapillaryFetcher = vi.fn(async () => ({ data: [] }));
      const route = makeRoute([atRoute(0), atRoute(600)], { id: 'fast' });
      const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher }), 10);
      expect(route.trafficControls).toHaveLength(1);
      expect(res.elapsedMs).toBeLessThanOrEqual(350);
    });

    it('A4: a hung Mapillary costs at most its own 1.5 s budget after the lights arrive', async () => {
      useClock();
      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(rightTurnLight(300)), 300));
      const hang = () => new Promise<never>(() => undefined);
      const route = rightTurnRoute('hang');
      const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher: hang }), 10);
      expect(route.trafficControls).toHaveLength(1);
      expect(res.elapsedMs).toBeGreaterThanOrEqual(1_790);
      expect(res.elapsedMs).toBeLessThanOrEqual(1_850); // 0.3 s Overpass + 1.5 s Mapillary budget (not the Overpass deadline)
    });

    it('respects a custom mapillaryBudgetMs override when provided', async () => {
      useClock();
      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(rightTurnLight(300)), 300));
      const hang = () => new Promise<never>(() => undefined);
      const route = rightTurnRoute('custom-mapillary-budget');
      const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher: hang, mapillaryBudgetMs: 400 }), 10);
      expect(route.trafficControls).toHaveLength(1);
      expect(res.elapsedMs).toBeGreaterThanOrEqual(690);
      expect(res.elapsedMs).toBeLessThanOrEqual(750); // 0.3 s Overpass + 0.4 s custom Mapillary budget
    });

    it('A4: Mapillary is not starved by a slow Overpass answer (own budget after the controls arrive)', async () => {
      useClock();
      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(rightTurnLight(300)), 4_800));
      const sign = destination(atRoute(300), 90, 8);
      // Like the real fetcher, it gives up when its signal aborts.
      const mapillaryFetcher = (_url: string, _headers: Record<string, string>, signal?: AbortSignal) =>
        new Promise<{ data: unknown[] }>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
          setTimeout(() => resolve({ data: [{ id: 's', object_value: 'regulatory--no-turn-on-red--g1', geometry: { type: 'Point', coordinates: [sign.lng, sign.lat] }, aligned_direction: 180 }] }), 500);
        });
      const route = rightTurnRoute('slow');
      const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher: mapillaryFetcher as never }), 10);
      expect(route.trafficControls![0].turnOnRed).toBe('prohibited'); // was aborted by the shared Overpass deadline
      expect(res.elapsedMs).toBeLessThanOrEqual(5_350);
    });

    it('A4 (guard): while elevation is still running, Mapillary may keep going (overlap), bounded by the hard deadline', async () => {
      useClock();
      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(rightTurnLight(300)), 300));
      const sign = destination(atRoute(300), 90, 8);
      const mapillaryFetcher = () =>
        new Promise<{ data: unknown[] }>((r) =>
          setTimeout(() => r({ data: [{ id: 's', object_value: 'regulatory--no-turn-on-red--g1', geometry: { type: 'Point', coordinates: [sign.lng, sign.lat] }, aligned_direction: 180 }] }), 1_900),
        );
      const elevation = new Promise((r) => setTimeout(r, 3_000));
      const route = rightTurnRoute('overlap');
      const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher: mapillaryFetcher as never, extendWhile: elevation }), 10);
      expect(route.trafficControls![0].turnOnRed).toBe('prohibited');
      expect(res.elapsedMs).toBeLessThanOrEqual(2_250); // returns when Mapillary answers, inside the elevation wait
    });

    it('timeouts are breaker events; pacer rejections and our own cancellations are not', () => {
      expect(isOverpassBreakerEvent(new UpstreamError('Overpass did not answer within 7 s', 'Overpass', undefined, 'TIMEOUT'))).toBe(true);
      expect(isOverpassBreakerEvent(new UpstreamError('provider is busy; try again shortly', 'pacer', 503))).toBe(false);
      expect(isOverpassBreakerEvent(new UpstreamError('Overpass request was cancelled', 'Overpass', undefined, 'CANCELLED'))).toBe(false);
      expect(isOverpassBreakerEvent(new UpstreamError('Overpass returned HTTP 504', 'Overpass', 504))).toBe(true);
    });

    it('uses a 6 s budget when nothing else is pending, and up to 8 s while elevation still runs', async () => {
      useClock();
      const slow: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(stopOnRoute(300)), 6_500));

      const a = makeRoute([atRoute(0), atRoute(600)], { id: 'a' });
      const ra = await timed(addTrafficControls([a], { fetcher: slow }));
      expect(ra.elapsedMs).toBeGreaterThanOrEqual(6_000);
      expect(ra.elapsedMs).toBeLessThan(6_100);
      expect(a.trafficControls).toBeUndefined();

      resetTrafficControlsState();
      const b = makeRoute([atRoute(0), atRoute(600)], { id: 'b' });
      const elevation = new Promise((r) => setTimeout(r, 7_000));
      const rb = await timed(addTrafficControls([b], { fetcher: slow, extendWhile: elevation }));
      expect(rb.elapsedMs).toBeGreaterThanOrEqual(6_500);
      expect(rb.elapsedMs).toBeLessThan(6_600);
      expect(b.trafficControls).toHaveLength(1);

      resetTrafficControlsState();
      const c = makeRoute([atRoute(0), atRoute(600)], { id: 'c' });
      const never = new Promise(() => undefined);
      const verySlow: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(stopOnRoute(300)), 9_000));
      const rc = await timed(addTrafficControls([c], { fetcher: verySlow, extendWhile: never }));
      expect(rc.elapsedMs).toBeGreaterThanOrEqual(8_000);
      expect(rc.elapsedMs).toBeLessThan(8_100);
    });

    it('soft budget is 6 s: a suburb-style Overpass answer at 5.5 s now arrives in time (was cut off at 5 s)', async () => {
      useClock();
      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(stopOnRoute(300)), 5_500));
      const route = makeRoute([atRoute(0), atRoute(600)], { id: 'suburb' });
      const res = await timed(addTrafficControls([route], { fetcher }), 10);
      expect(res.value).toBeUndefined();
      expect(route.trafficControls).toHaveLength(1);
      expect(res.elapsedMs).toBeGreaterThanOrEqual(5_500);
      expect(res.elapsedMs).toBeLessThan(5_550);
    });

    it('a hung Overpass still returns by ~6 s with one warning when nothing else is pending', async () => {
      useClock();
      const hang: OverpassFetcher = () => new Promise<never>(() => undefined);
      const mapillaryFetcher = vi.fn(async () => ({ data: [] }));
      const route = rightTurnRoute('hung');
      const res = await timed(addTrafficControls([route], { fetcher: hang, mapillaryFetcher }), 10);
      expect(res.value).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(route.trafficControls).toBeUndefined();
      expect(mapillaryFetcher).not.toHaveBeenCalled(); // no lights, nothing to look up
      expect(res.elapsedMs).toBeGreaterThanOrEqual(6_000);
      expect(res.elapsedMs).toBeLessThan(6_050);
    });

    it('lights that arrive just before the 6 s soft budget still get the full Mapillary budget, inside the 8 s cap', async () => {
      useClock();
      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(rightTurnLight(300)), 5_900));
      const hang = () => new Promise<never>(() => undefined);
      const route = rightTurnRoute('late');
      const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher: hang }), 10);
      expect(route.trafficControls).toHaveLength(1);
      expect(res.elapsedMs).toBeGreaterThanOrEqual(7_390); // 5.9 s Overpass + 1.5 s Mapillary
      expect(res.elapsedMs).toBeLessThan(7_450);
    });

    it('Mapillary is clamped to what is left of the 8 s hard cap after a long Overpass wait (was up to +1.5 s past it)', async () => {
      useClock();
      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(rightTurnLight(300)), 7_500));
      const hang = vi.fn(() => new Promise<never>(() => undefined));
      const never = new Promise(() => undefined); // elevation still running: Overpass may use the full 8 s
      const route = rightTurnRoute('clamped');
      const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher: hang, extendWhile: never }), 10);
      expect(route.trafficControls).toHaveLength(1);
      expect(hang).toHaveBeenCalled(); // 0.5 s left: worth a try
      expect(res.elapsedMs).toBeGreaterThanOrEqual(7_990);
      expect(res.elapsedMs).toBeLessThanOrEqual(8_010);
    });

    it('Q5: right on red for the best candidate starts while slower alternative chunks are still loading', async () => {
      useClock();
      const t0 = Date.now();
      let n = 0;
      // Chunk 1 is the best candidate's (500 ms); the alternative's chunks take 3 s.
      const fetcher: OverpassFetcher = () => {
        const i = ++n;
        return new Promise((r) => setTimeout(() => r(i === 1 ? rightTurnLight(300) : { elements: [] }), i === 1 ? 500 : 3_000));
      };
      const sign = destination(atRoute(300), 90, 8);
      const started: number[] = [];
      const mapillaryFetcher = vi.fn(() => {
        started.push(Date.now() - t0);
        return new Promise((r) =>
          setTimeout(
            () =>
              r({
                data: [
                  {
                    id: 'ntor-early',
                    object_value: 'regulatory--no-turn-on-red--g1',
                    geometry: { type: 'Point' as const, coordinates: [sign.lng, sign.lat] as [number, number] },
                    aligned_direction: 180,
                  },
                ],
              }),
            1_000,
          ),
        );
      });
      const best = rightTurnRoute('best');
      const alt = zigzagRoute(150, 60, { id: 'alt', originShiftM: 2_000 });
      const res = await timed(addTrafficControls([best, alt], { fetcher, mapillaryFetcher: mapillaryFetcher as never }), 10);
      expect(n).toBeGreaterThanOrEqual(2); // the alternative really had its own, slower chunk
      expect(res.value).toBeUndefined();
      expect(started).toEqual([500]); // started as soon as the best candidate's chunk was in (was after 3 s)
      expect(mapillaryFetcher).toHaveBeenCalledTimes(1); // the final lookup reused it
      expect(best.trafficControls![0].turnOnRed).toBe('prohibited');
      expect(controlTurnOnRedSources.get(best.trafficControls![0])).toBe('mapillary');
      expect(alt.trafficControls).toEqual([]);
      expect(res.elapsedMs).toBeLessThanOrEqual(3_020); // was ~4 s: Mapillary ran only after the 3 s chunk
    });

    it('with under 250 ms left before the hard cap no Mapillary call is started, but cached signs still apply', async () => {
      useClock();
      const warmRoute = makeRoute([atRoute(0), atRoute(300), destination(atRoute(300), 90, 300)], {
        id: 'warm-cache',
        maneuvers: [{ distanceM: 300, type: 'turn-right', instruction: 'Turn right', likelyStop: true }],
      });
      const sign = destination(atRoute(300), 90, 8);
      const warmFetcher: OverpassFetcher = async () => rightTurnLight(300);
      const warmMapillary = vi.fn(async () => ({
        data: [
          {
            id: 'ntor-1',
            object_value: 'regulatory--no-turn-on-red--g1',
            geometry: { type: 'Point' as const, coordinates: [sign.lng, sign.lat] as [number, number] },
            aligned_direction: 180,
          },
        ],
      }));
      await addTrafficControls([warmRoute], { fetcher: warmFetcher, mapillaryFetcher: warmMapillary as never });
      expect(warmMapillary).toHaveBeenCalledTimes(1);
      expect(warmRoute.trafficControls![0].turnOnRed).toBe('prohibited');

      const fetcher: OverpassFetcher = () => new Promise((r) => setTimeout(() => r(rightTurnLight(300)), 7_850));
      const mapillaryFetcher = vi.fn(async () => ({ data: [] }));
      const never = new Promise(() => undefined);
      const route = rightTurnRoute('no-time');
      const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher: mapillaryFetcher as never, extendWhile: never }), 10);
      expect(res.value).toBeUndefined();
      expect(route.trafficControls).toHaveLength(1);
      expect(route.trafficControls![0].turnOnRed).toBe('prohibited');
      expect(mapillaryFetcher).not.toHaveBeenCalled();
      expect(res.elapsedMs).toBeLessThan(7_900); // returns right after matching, well inside the cap
    });

    describe('never runs past the 8 s hard cap (Overpass + right on red)', () => {
      const overpassDelays = [5_500, 6_000, 6_500, 7_000, 7_500, 7_800, 7_900, 'hang'] as const;
      const elevations = [
        ['no elevation', undefined],
        ['elevation 7 s', 7_000],
        ['elevation never settles', Infinity],
      ] as const;
      for (const delay of overpassDelays) {
        for (const [label, elevationMs] of elevations) {
          it(`Overpass ${delay === 'hang' ? 'hung' : `${delay} ms`}, ${label}, Mapillary hung`, async () => {
            useClock();
            const fetcher: OverpassFetcher = () =>
              delay === 'hang' ? new Promise<never>(() => undefined) : new Promise((r) => setTimeout(() => r(rightTurnLight(300)), delay));
            const hang = () => new Promise<never>(() => undefined);
            const extendWhile =
              elevationMs === undefined ? undefined : elevationMs === Infinity ? new Promise(() => undefined) : new Promise((r) => setTimeout(r, elevationMs));
            const route = rightTurnRoute(`cap-${delay}-${label}`);
            const res = await timed(addTrafficControls([route], { fetcher, mapillaryFetcher: hang, extendWhile }), 10);
            expect(res.elapsedMs).toBeLessThanOrEqual(8_010); // one 10 ms clock step of slack
          });
        }
      }
    });

    it('in-flight fetches keep running past the deadline and warm the cache', async () => {
      useClock();
      const fetcher = vi.fn<OverpassFetcher>(() => new Promise((r) => setTimeout(() => r(stopOnRoute(300)), 6_500)));
      const a = makeRoute([atRoute(0), atRoute(600)], { id: 'a' });
      expect((await timed(addTrafficControls([a], { fetcher }))).value).toBe(TRAFFIC_CONTROLS_WARNING);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(trafficControlsCacheStats().entries).toBe(1);
      const b = makeRoute([atRoute(0), atRoute(600)], { id: 'b' });
      expect(await addTrafficControls([b], { fetcher })).toBeUndefined();
      // The original + its two early halves (started after 3 s of silence; just as slow here).
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(b.trafficControls).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // Items 4 & 5: whole candidates in rank order; caps that converge on retries
  // -------------------------------------------------------------------------

  describe('fix 4/5: per-request budget, rank order and long trips', () => {
    it('plans candidates in rank order; one that only partly fits the budget gets the stretches that fit, and converges on retry', async () => {
      // Two distinct zigzag routes needing 5 calls each: the budget (8) fits all of the first and 3/5 of the second.
      const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [] }));
      const a = zigzagRoute(380, 60, { id: 'a' });
      const b = zigzagRoute(380, 60, { id: 'b', originShiftM: 2_000 });
      expect(await addTrafficControls([a, b], { fetcher })).toBe(TRAFFIC_CONTROLS_SKIPPED_WARNING);
      expect(fetcher).toHaveBeenCalledTimes(8);
      expect(a.trafficControls).toEqual([]);
      expect(a.trafficControlsUnknownSpans).toBeUndefined();
      // `b` is known up to where the budget ran out; only the rest is unknown (was: all of `b` unknown).
      expect(b.trafficControls).toEqual([]);
      const unknown = b.trafficControlsUnknownSpans!;
      expect(unknown).toHaveLength(1);
      expect(unknown[0].endM).toBeCloseTo(b.lengthM, 0);
      expect(unknown[0].startM).toBeGreaterThan(0.5 * b.lengthM);
      expect(unknown[0].startM).toBeLessThan(0.7 * b.lengthM);
      expect(trafficControlsCacheStats().entries).toBe(8);

      const a2 = zigzagRoute(380, 60, { id: 'a' });
      const b2 = zigzagRoute(380, 60, { id: 'b', originShiftM: 2_000 });
      expect(await addTrafficControls([a2, b2], { fetcher })).toBeUndefined();
      expect(a2.trafficControls).toEqual([]);
      expect(b2.trafficControls).toEqual([]);
      expect(b2.trafficControlsUnknownSpans).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(10); // only b's 2 missing chunks
    });

    it('Q1: the partly planned candidate is fetched with the others, in parallel (no slow background warm-up)', async () => {
      useClock();
      const fetcher = vi.fn<OverpassFetcher>(() => new Promise((r) => setTimeout(() => r({ elements: [] }), 500)));
      const a = zigzagRoute(380, 60, { id: 'a' });
      const b = zigzagRoute(380, 60, { id: 'b', originShiftM: 2_000 });
      const res = await timed(addTrafficControls([a, b], { fetcher }));
      expect(res.value).toBe(TRAFFIC_CONTROLS_SKIPPED_WARNING);
      expect(a.trafficControls).toEqual([]);
      expect(b.trafficControls).toEqual([]);
      expect(res.elapsedMs).toBeLessThanOrEqual(1_100); // 8 calls, 6 at a time, 500 ms each
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetcher).toHaveBeenCalledTimes(8); // the 8-call budget, nothing more
    });

    it('Q1: a chunk cut by the deadline loses only its own stretch', async () => {
      useClock();
      let n = 0;
      const fetcher = vi.fn<OverpassFetcher>(() => {
        const i = ++n;
        // The first chunk and its early halves (calls 9 and 10) are all too slow for the deadline.
        return new Promise((r) => setTimeout(() => r({ elements: [] }), i === 1 || i > 8 ? 7_000 : 100));
      });
      const a = zigzagRoute(380, 60, { id: 'a' });
      const b = zigzagRoute(380, 60, { id: 'b', originShiftM: 2_000 });
      const res = await timed(addTrafficControls([a, b], { fetcher }));
      expect(res.value).toBe(TRAFFIC_CONTROLS_PARTIAL_WARNING);
      expect(res.elapsedMs).toBeLessThanOrEqual(6_050);
      // `a`'s first chunk (its first 80 vertices, ~6.2 km) never arrived; the rest of `a` is known.
      expect(a.trafficControls).toEqual([]);
      expect(a.trafficControlsUnknownSpans).toHaveLength(1);
      expect(a.trafficControlsUnknownSpans![0].startM).toBe(0);
      expect(a.trafficControlsUnknownSpans![0].endM).toBeGreaterThan(5_500);
      expect(a.trafficControlsUnknownSpans![0].endM).toBeLessThan(7_000);
      expect(b.trafficControls).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetcher).toHaveBeenCalledTimes(10); // 8 planned + the slow chunk's early halves
      expect(trafficControlsCacheStats().entries).toBe(10); // the late chunk and its halves still warmed the cache
    });

    it('a 75 km rural trip gets data without a warning (8 x 15 km chunk cap)', async () => {
      const route = makeRoute(
        Array.from({ length: 23 }, (_, i) => atRoute(i * 3_500, 0, i % 2 ? 30 : 0)),
        { roadSections: [{ startDistanceM: 0, endDistanceM: 80_000, kind: 'rural' }] },
      );
      expect(route.lengthM).toBeGreaterThan(75_000);
      const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [] }));
      expect(await addTrafficControls([route], { fetcher })).toBeUndefined();
      expect(route.trafficControls).toEqual([]);
      expect(fetcher.mock.calls.length).toBeLessThanOrEqual(6);
    });

    it('a 160 km rural trip gets its first stretch at once and converges over retries', async () => {
      const coords = Array.from({ length: 33 }, (_, i) => atRoute(i * 5_000, 0, i % 2 ? 30 : 0));
      const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [] }));
      const first = makeRoute(coords);
      expect(await addTrafficControls([first], { fetcher })).toBe(TRAFFIC_CONTROLS_SKIPPED_WARNING);
      expect(fetcher).toHaveBeenCalledTimes(8);
      expect(trafficControlsCacheStats().entries).toBe(8);
      // Known up to where the budget ran out (~80 km with 5 km vertices packed <= 15 km/chunk).
      expect(first.trafficControls).toEqual([]);
      expect(first.trafficControlsUnknownSpans).toHaveLength(1);
      expect(first.trafficControlsUnknownSpans![0].startM).toBeGreaterThan(75_000);
      const second = makeRoute(coords);
      expect(await addTrafficControls([second], { fetcher })).toBeUndefined();
      expect(second.trafficControls).toEqual([]);
      expect(second.trafficControlsUnknownSpans).toBeUndefined();
    });

    it('skips short connectors between two motorway sections but keeps town stretches and route ends', () => {
      const route = makeRoute([atRoute(0), atRoute(100_000)], {
        roadSections: [
          { startDistanceM: 0, endDistanceM: 800, kind: 'urban' },
          { startDistanceM: 800, endDistanceM: 40_000, kind: 'motorway' },
          { startDistanceM: 40_000, endDistanceM: 40_100, kind: 'rural' }, // 100 m interchange connector
          { startDistanceM: 40_100, endDistanceM: 60_000, kind: 'motorway' },
          { startDistanceM: 60_000, endDistanceM: 62_000, kind: 'urban' }, // town
          { startDistanceM: 62_000, endDistanceM: 99_950, kind: 'motorway' },
          { startDistanceM: 99_950, endDistanceM: 100_000, kind: 'urban' }, // short end: kept
        ],
      });
      expect(nonMotorwaySpans(route)).toHaveLength(4);
      expect(queryableSpans(route).map((s) => Math.round(s.start))).toEqual([0, 60_000, 99_950]);
    });
  });

  // -------------------------------------------------------------------------
  // Item 6: pacer overflow never opens the breaker
  // -------------------------------------------------------------------------

  it('fix 6: local pacer queue overflow rejects without opening any endpoint breaker', async () => {
    useClock();
    mockOverpass(() => 'hang');
    const ac = new AbortController();
    const settled = Array.from({ length: 40 }, () =>
      defaultOverpassFetcher('[out:json];out;', ac.signal).then(
        () => 'ok',
        (e: unknown) => e,
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    ac.abort();
    const results = await Promise.all(settled);
    expect(results.some((e) => e instanceof UpstreamError && e.provider === 'pacer')).toBe(true);
    expect(overpassEndpointStatus().every((e) => !e.blocked)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Item 7: one request's abort/deadline never kills another's shared fetch
  // -------------------------------------------------------------------------

  describe('fix 7: shared in-flight fetches are ref-counted', () => {
    it('an aborted request leaves the shared fetch running for the other waiter', async () => {
      let captured: AbortSignal | undefined;
      let release!: (r: OverpassResponse) => void;
      const fetcher = vi.fn<OverpassFetcher>((_q, signal) => {
        captured = signal;
        return new Promise((r) => (release = r));
      });
      const ac1 = new AbortController();
      const r1 = makeRoute([atRoute(0), atRoute(600)], { id: 'r1' });
      const r2 = makeRoute([atRoute(0), atRoute(600)], { id: 'r2' });
      const p1 = addTrafficControls([r1], { fetcher, signal: ac1.signal });
      const p2 = addTrafficControls([r2], { fetcher });
      await new Promise((r) => setTimeout(r, 0));
      expect(fetcher).toHaveBeenCalledTimes(1);

      ac1.abort();
      expect(await p1).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(captured!.aborted).toBe(false);

      release(stopOnRoute(300));
      expect(await p2).toBeUndefined();
      expect(r2.trafficControls).toHaveLength(1);
    });

    it("one request's short deadline does not cancel the fetch another request waits on; all waiters gone aborts it", async () => {
      let captured: AbortSignal | undefined;
      let release!: (r: OverpassResponse) => void;
      const fetcher = vi.fn<OverpassFetcher>((_q, signal) => {
        captured = signal;
        return new Promise((r) => (release = r));
      });
      const r1 = makeRoute([atRoute(0), atRoute(600)], { id: 'r1' });
      const r2 = makeRoute([atRoute(0), atRoute(600)], { id: 'r2' });
      const p1 = addTrafficControls([r1], { fetcher, deadlineMs: 5 });
      const p2 = addTrafficControls([r2], { fetcher });
      expect(await p1).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(captured!.aborted).toBe(false);
      release(stopOnRoute(300));
      expect(await p2).toBeUndefined();

      resetTrafficControlsState();
      const a = new AbortController();
      const b = new AbortController();
      const q1 = addTrafficControls([makeRoute([atRoute(0), atRoute(600)])], { fetcher, signal: a.signal });
      const q2 = addTrafficControls([makeRoute([atRoute(0), atRoute(600)])], { fetcher, signal: b.signal });
      await new Promise((r) => setTimeout(r, 0));
      a.abort();
      await q1;
      expect(captured!.aborted).toBe(false);
      b.abort();
      await q2;
      expect(captured!.aborted).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Item 8 (+ tester variant): two-way stops on intersection nodes
  // -------------------------------------------------------------------------

  describe('fix 8: undirected two-way stops at intersections', () => {
    // Route runs north; intersection X at 300 m.
    const X = () => atRoute(300);
    const crossThrough = () =>
      makeWay(801, [810, 2, 811], [atRoute(300, 0, -80), X(), atRoute(300, 0, 80)], { highway: 'residential', name: 'Oak Avenue' });

    it('skips an undirected stop on a node the route runs straight through (cross road passes through)', () => {
      const route = makeRoute([atRoute(0), atRoute(600)]);
      const main = makeWay(800, [1, 2, 3], [atRoute(0), X(), atRoute(600)], { highway: 'secondary', name: 'Middlefield Road' });
      expect(matchControls(route, [makeNode(2, X(), { highway: 'stop' })], [main, crossThrough()])).toEqual([]);
      // direction=forward is relative to an unknown way at a shared node: still ambiguous.
      expect(matchControls(route, [makeNode(2, X(), { highway: 'stop', direction: 'forward' })], [main, crossThrough()])).toEqual([]);
      // A compass direction pointing along the route ties it to the route.
      expect(matchControls(route, [makeNode(2, X(), { highway: 'stop', direction: 'north' })], [main, crossThrough()])).toHaveLength(1);
    });

    it('skips an undirected stop at the end node of a terminating side street when the route runs straight through (Cantrill Dr case)', () => {
      const route = makeRoute([atRoute(0), atRoute(600)]);
      const secondSt = makeWay(820, [1, 2, 3], [atRoute(0), X(), atRoute(600)], { highway: 'tertiary', name: '2nd Street' });
      const cantrill = makeWay(821, [830, 831, 2], [atRoute(300, 0, 200), atRoute(300, 0, 100), X()], {
        highway: 'residential',
        name: 'Cantrill Drive',
      });
      expect(matchControls(route, [makeNode(2, X(), { highway: 'stop' })], [secondSt, cantrill])).toEqual([]);
    });

    it('keeps the stop for a route coming up the stem of a T-junction and turning (cross street split or not)', () => {
      const route = makeRoute([atRoute(0), X(), atRoute(300, 0, 300)]);
      const stem = makeWay(840, [1, 841, 2], [atRoute(0), atRoute(150), X()], { highway: 'residential', name: 'Stem Street' });
      const controls = matchControls(route, [makeNode(2, X(), { highway: 'stop' })], [stem, crossThrough()]);
      expect(controls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);

      const west = makeWay(850, [851, 2], [atRoute(300, 0, -80), X()], { highway: 'residential', name: 'Oak Avenue' });
      const east = makeWay(852, [2, 853], [X(), atRoute(300, 0, 80)], { highway: 'residential', name: 'Oak Avenue' });
      expect(matchControls(route, [makeNode(2, X(), { highway: 'stop' })], [stem, west, east])).toHaveLength(1);
    });

    it('uses stop=minor with road classes, and keeps the cross-street approach-node case', () => {
      const route = makeRoute([atRoute(0), atRoute(600)]);
      const minor = makeWay(860, [1, 2, 3], [atRoute(0), X(), atRoute(600)], { highway: 'residential', name: 'Minor St' });
      const major = makeWay(861, [870, 2, 871], [atRoute(300, 0, -80), X(), atRoute(300, 0, 80)], { highway: 'primary', name: 'Major Ave' });
      expect(matchControls(route, [makeNode(2, X(), { highway: 'stop', stop: 'minor' })], [minor, major])).toHaveLength(1);
      const routeOnMajor = { ...minor, tags: { highway: 'primary' } };
      const crossMinor = { ...major, tags: { highway: 'residential' } };
      expect(matchControls(route, [makeNode(2, X(), { highway: 'stop', stop: 'minor' })], [routeOnMajor, crossMinor])).toEqual([]);

      // Stop node on the route's own way 8 m before the intersection (the common OSM tagging) is kept.
      const approach = makeWay(880, [1, 881, 2, 3], [atRoute(0), atRoute(292), X(), atRoute(600)], { highway: 'residential', name: 'Elm St' });
      const controls = matchControls(route, [makeNode(881, atRoute(292), { highway: 'stop' })], [approach, crossThrough()]);
      expect(controls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);
      expect(controls[0].distanceM).toBeCloseTo(292, 0);
    });
  });

  // -------------------------------------------------------------------------
  // Item 9: parallel service / frontage ways
  // -------------------------------------------------------------------------

  it('fix 9: a stop on a parallel service road 8 m away is ignored, but counts when the route is on it', () => {
    const route = makeRoute([atRoute(0), atRoute(600)]);
    const frontage = makeWay(900, [901, 902, 903], [atRoute(0, 0, 8), atRoute(300, 0, 8), atRoute(600, 0, 8)], {
      highway: 'service',
      service: 'driveway',
    });
    expect(matchControls(route, [makeNode(902, atRoute(300, 0, 8), { highway: 'stop' })], [frontage])).toEqual([]);
    const onIt = makeWay(910, [911, 912, 913], [atRoute(0, 0, 2), atRoute(300, 0, 2), atRoute(600, 0, 2)], { highway: 'service' });
    expect(matchControls(route, [makeNode(912, atRoute(300, 0, 2), { highway: 'stop' })], [onIt])).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Item 10: memory accounting, trimming and eviction keep the index in sync
  // -------------------------------------------------------------------------

  describe('fix 10: memory', () => {
    it('trims long ways to the stretch around control nodes and keeps only the tags matching uses', () => {
      const coords = Array.from({ length: 300 }, (_, i) => atRoute(i * 20));
      const ids = coords.map((_, i) => 5_000 + i);
      const parsed = parseOverpassResponse({
        elements: [
          { ...makeNode(5_150, coords[150], { highway: 'traffic_signals' }), tags: { highway: 'traffic_signals', note: 'x'.repeat(500), source: 'survey' } },
          { ...makeWay(77, ids, coords, { highway: 'primary', name: 'Long Road' }), tags: { highway: 'primary', name: 'Long Road', surface: 'asphalt', lanes: '4' } },
        ],
      });
      expect(parsed.nodes[0].tags).toEqual({ highway: 'traffic_signals' });
      expect(parsed.ways[0].tags).toEqual({ highway: 'primary', name: 'Long Road', lanes: '4' });
      expect(parsed.ways[0].geometry!.length).toBeLessThanOrEqual(6);
      const route = makeRoute([atRoute(0), atRoute(6_000)]);
      expect(matchControls(route, parsed.nodes, parsed.ways)).toHaveLength(1);
    });

    it('accounts realistic heap per chunk and evicts to the byte budget with the corridor index in sync', async () => {
      const fat = (i: number): OverpassResponse => ({
        elements: Array.from({ length: 2_000 }, (_, k) => makeNode(i * 10_000 + k, atRoute(k), { highway: 'traffic_signals' })),
      });
      for (let i = 0; i < 45; i++) {
        const route = makeRoute([atRoute(0, 90, i * 1_000), atRoute(600, 90, i * 1_000)]);
        await addTrafficControls([route], { fetcher: async () => fat(i) });
      }
      const stats = trafficControlsCacheStats();
      expect(stats.bytes).toBeLessThanOrEqual(12 * 1024 * 1024);
      expect(stats.entries).toBeLessThan(45);
      expect(stats.bytes / stats.entries).toBeGreaterThanOrEqual(2_000 * 150);
      expect(stats.indexed).toBe(stats.entries);
    });
  });

  // -------------------------------------------------------------------------
  // Item 11 + new: misc
  // -------------------------------------------------------------------------

  describe('fix 11: misc', () => {
    it('accepts full-word and "-bound" directions', () => {
      const route = makeRoute([atRoute(0), atRoute(1000)]);
      const way = makeWay(1100, [1, 2, 3, 4, 5], [atRoute(0), atRoute(150), atRoute(300), atRoute(450), atRoute(600)], { highway: 'tertiary' });
      const nodes = [
        makeNode(2, atRoute(150), { highway: 'stop', direction: 'south' }), // opposite -> excluded
        makeNode(3, atRoute(300), { highway: 'stop', direction: 'north' }), // included
        makeNode(4, atRoute(450), { highway: 'traffic_signals', 'traffic_signals:direction': 'North-Northeast' }), // 22.5 deg -> included
        makeNode(5, atRoute(600), { highway: 'stop', direction: 'southbound' }), // excluded
      ];
      expect(matchControls(route, nodes, [way]).map((c) => Math.round(c.distanceM))).toEqual([300, 450]);
    });

    it('prefers overpass.openstreetmap.fr, then overpass-api.de, and falls back to private.coffee last', async () => {
      expect(OVERPASS_ENDPOINTS[0]).toBe('https://overpass.openstreetmap.fr/api/interpreter');
      expect(OVERPASS_ENDPOINTS.at(-1)).toBe('https://overpass.private.coffee/api/interpreter');
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonResponse({}, 429))
        .mockResolvedValueOnce(new Response('busy', { status: 504 }))
        .mockResolvedValueOnce(jsonResponse({ elements: [] }));
      await expect(defaultOverpassFetcher('[out:json];out;')).resolves.toEqual({ elements: [] });
      expect(spy.mock.calls.map((c) => new URL(String(c[0])).hostname)).toEqual([
        'overpass.openstreetmap.fr',
        'overpass-api.de',
        'overpass.private.coffee',
      ]);
    });

    it('ignores railway level-crossing, emergency, ramp-meter and blinker signals (and asks Overpass not to send them)', () => {
      const route = makeRoute([atRoute(0), atRoute(1000)]);
      const way = makeWay(1200, [1, 2, 3, 4, 5, 6], [atRoute(0), atRoute(150), atRoute(300), atRoute(450), atRoute(600), atRoute(750)], {
        highway: 'secondary',
      });
      const nodes = [
        makeNode(2, atRoute(150), { highway: 'traffic_signals', traffic_signals: 'level_crossing' }),
        makeNode(3, atRoute(300), { highway: 'traffic_signals', traffic_signals: 'emergency' }),
        makeNode(4, atRoute(450), { highway: 'traffic_signals', traffic_signals: 'ramp_meter' }),
        makeNode(5, atRoute(600), { highway: 'traffic_signals', traffic_signals: 'blinker' }),
        makeNode(6, atRoute(750), { highway: 'traffic_signals', traffic_signals: 'signal' }),
      ];
      expect(matchControls(route, nodes, [way]).map((c) => Math.round(c.distanceM))).toEqual([750]);
      expect(parseOverpassResponse({ elements: [...nodes, way] }).nodes.map((n) => n.id)).toEqual([6]);
      expect(buildOverpassQuery([atRoute(0), atRoute(10)])).toContain('"traffic_signals"!~"^(level_crossing|emergency|ramp_meter|blinker)$"');
    });
  });

  // -------------------------------------------------------------------------
  // Partial results: a trouble spot (often near an odd destination) never blanks the whole route
  // -------------------------------------------------------------------------

  describe('partial controls: a failed stretch loses only itself', () => {
    /** 100 m steps north with a 12 m wiggle every other vertex, so simplification keeps them (n >= 30 isolates the tail). */
    function wiggleRoute(n: number, opts: { id?: string; detour?: [number, number] } = {}): RouteCandidate {
      const coords = Array.from({ length: n }, (_, i) => {
        const east = opts.detour && i >= opts.detour[0] && i <= opts.detour[1] ? 300 : 0;
        return atRoute(i * 100, 0, east + (i % 2 ? 12 : 0));
      });
      return makeRoute(coords, { id: opts.id });
    }
    /** A stop sign on an even vertex (on the route) at `northM` north of the origin, on its own north-south way. */
    function stopAtNorth(northM: number, id: number): OverpassElement[] {
      return [
        makeNode(id, atRoute(northM), { highway: 'stop' }),
        makeWay(id + 100_000, [id - 1, id, id + 1], [atRoute(northM - 100), atRoute(northM), atRoute(northM + 100)], {
          highway: 'residential',
          name: `St ${id}`,
        }),
      ];
    }
    const HEAD_STOP = 400;
    const TAIL_STOP = 4_600;
    const key5 = (p: LatLng) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
    /** True for the destination-tail chunk's query (the only one that reaches the last vertex). */
    const isTailQuery = (q: string, route: RouteCandidate) => q.includes(key5(route.points.at(-1)!));
    const exploded = () => Promise.reject(new UpstreamError('Overpass returned HTTP 502', 'Overpass', 502));

    it('a heavy single-call route gets its destination tail in its own call', async () => {
      const route = wiggleRoute(50);
      const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [] }));
      expect(await addTrafficControls([route], { fetcher })).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls.filter(([q]) => isTailQuery(q, route))).toHaveLength(1);
    });

    it('multi-chunk, one chunk fails: the healthy chunk’s controls survive, the failed stretch is unknown, partial warning', async () => {
      const route = wiggleRoute(50);
      const fetcher = vi.fn<OverpassFetcher>(async (q) => (isTailQuery(q, route) ? { elements: stopAtNorth(TAIL_STOP, 5001) } : exploded()));
      expect(await addTrafficControls([route], { fetcher })).toBe(TRAFFIC_CONTROLS_PARTIAL_WARNING);
      expect(route.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);
      expect(route.trafficControls![0].distanceM).toBeGreaterThan(4_500);
      // Unknown from the start to where the tail call begins (~1.5 km before the end); nothing claimed there.
      const unknown = route.trafficControlsUnknownSpans!;
      expect(unknown).toHaveLength(1);
      expect(unknown[0].startM).toBe(0);
      expect(unknown[0].endM).toBeGreaterThan(route.lengthM - 1_600);
      expect(unknown[0].endM).toBeLessThan(route.lengthM - 1_400);
    });

    it('a shared destination-tail chunk fails on a multi-candidate request: every candidate keeps its other controls', async () => {
      const a = wiggleRoute(50, { id: 'a' });
      const b = wiggleRoute(50, { id: 'b', detour: [10, 16] });
      const fetcher = vi.fn<OverpassFetcher>(async (q) => (isTailQuery(q, a) ? exploded() : { elements: stopAtNorth(HEAD_STOP, 4001) }));
      expect(await addTrafficControls([a, b], { fetcher })).toBe(TRAFFIC_CONTROLS_PARTIAL_WARNING);
      // One head call (a's head + b's detour packed together) and one shared tail call.
      expect(fetcher).toHaveBeenCalledTimes(2);
      for (const c of [a, b]) {
        expect(c.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);
        expect(c.trafficControls![0].distanceM).toBeLessThan(500);
        const unknown = c.trafficControlsUnknownSpans!;
        expect(unknown).toHaveLength(1);
        expect(unknown[0].endM).toBeCloseTo(c.lengthM, 0);
        expect(c.lengthM - unknown[0].startM).toBeGreaterThan(1_400);
        expect(c.lengthM - unknown[0].startM).toBeLessThan(1_600);
      }
    });

    it('a chunk that times out is split in two and retried; the halves complete the route', async () => {
      const route = makeRoute([atRoute(0), atRoute(2_000)]);
      const data = { elements: [...stopAtNorth(500, 6001), ...stopAtNorth(1_500, 6002)] };
      let first = true;
      const fetcher = vi.fn<OverpassFetcher>(async () => {
        if (first) {
          first = false;
          throw new UpstreamError('Overpass did not answer within 7 s', 'Overpass', undefined, 'TIMEOUT');
        }
        return data;
      });
      expect(await addTrafficControls([route], { fetcher })).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(route.trafficControls?.map((c) => Math.round(c.distanceM))).toEqual([500, 1_500]);
      expect(route.trafficControlsUnknownSpans).toBeUndefined();
      expect(trafficControlsCacheStats().entries).toBe(2); // the two halves
    });

    it('when a split half keeps failing, only its stretch is unknown (partial)', async () => {
      const route = makeRoute([atRoute(0), atRoute(2_000)]);
      const end = key5(route.points.at(-1)!);
      let n = 0;
      const fetcher = vi.fn<OverpassFetcher>(async (q) => {
        if (n++ === 0 || q.includes(end)) throw new UpstreamError('Overpass did not answer within 7 s', 'Overpass', undefined, 'TIMEOUT');
        return { elements: stopAtNorth(500, 6001) };
      });
      expect(await addTrafficControls([route], { fetcher })).toBe(TRAFFIC_CONTROLS_PARTIAL_WARNING);
      // 2 km -> two 1 km halves; the failing half is split once more (split budget: 4 calls), its last 500 m fail again.
      expect(fetcher).toHaveBeenCalledTimes(5);
      expect(route.trafficControls?.map((c) => Math.round(c.distanceM))).toEqual([500]);
      const unknown = route.trafficControlsUnknownSpans!;
      expect(unknown).toHaveLength(1);
      expect(unknown[0].startM).toBeGreaterThan(1_400);
      expect(unknown[0].startM).toBeLessThan(1_600);
      expect(unknown[0].endM).toBeCloseTo(2_000, 0);
    });

    it('a time-out too late to wait for is split in the background, so a refresh converges without asking again', async () => {
      useClock();
      const route = makeRoute([atRoute(0), atRoute(2_000)]);
      let n = 0;
      const fetcher = vi.fn<OverpassFetcher>(
        () =>
          new Promise((resolve, reject) => {
            const i = n++;
            setTimeout(
              () => (i === 0 ? reject(new UpstreamError('Overpass did not answer within 7 s', 'Overpass', undefined, 'TIMEOUT')) : resolve({ elements: stopAtNorth(500, 6001) })),
              i === 0 ? 2_900 : 300, // fails just before an early split would start
            );
          }),
      );
      const res = await timed(addTrafficControls([route], { fetcher, softDeadlineMs: 4_000 }));
      // 1.1 s of budget left when it failed: too little to wait for the halves, so this answer has no lights.
      expect(res.value).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(route.trafficControls).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(trafficControlsCacheStats().entries).toBe(2);
      const again = makeRoute([atRoute(0), atRoute(2_000)]);
      expect(await addTrafficControls([again], { fetcher })).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(3); // the cached halves cover it
      expect(again.trafficControls).toHaveLength(1);
    });

    it('a right-on-red failure keeps the matched controls', async () => {
      const route = rightTurnRoute('ror-throws');
      (route as unknown as { maneuvers: unknown }).maneuvers = null; // movementAtControl throws inside populateRightOnRed
      const fetcher = vi.fn<OverpassFetcher>(async () => rightTurnLight(300));
      expect(await addTrafficControls([route], { fetcher, mapillaryFetcher: async () => ({ data: [] }) })).toBeUndefined();
      expect(route.trafficControls).toEqual([expect.objectContaining({ kind: 'signal', crossStreet: 'Cross St' })]);
    });

    it('drops duplicate end points and never uses a zero-length segment for a bearing', async () => {
      // An eastbound route that ends with the same point three times (an off-road destination snapped twice).
      const east = (d: number) => atRoute(d, 90);
      const end = east(600);
      const route = makeRoute([east(0), east(300), end, end, end]);
      // A stop on a north-south street at the end point: the zero-length segments used to get bearing 0 (north),
      // which lined up with that street and matched a stop the eastbound route never faces.
      const elements = [
        makeNode(7001, end, { highway: 'stop' }),
        makeWay(7002, [7000, 7001, 7003], [destination(end, 180, 100), end, destination(end, 0, 100)], { highway: 'residential', name: 'Cross' }),
        makeNode(7101, east(300), { highway: 'stop' }),
        makeWay(7102, [7100, 7101, 7103], [east(200), east(300), east(400)], { highway: 'residential', name: 'Main' }),
      ];
      const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements }));
      expect(await addTrafficControls([route], { fetcher })).toBeUndefined();
      const [query] = fetcher.mock.calls[0];
      const around = query.match(/around:25,([^)]*)\)/)![1].split(',');
      const pairs = Array.from({ length: around.length / 2 }, (_, i) => `${around[2 * i]},${around[2 * i + 1]}`);
      expect(pairs.every((p, i) => i === 0 || p !== pairs[i - 1])).toBe(true); // no `A,A` in the around list
      expect(route.trafficControls?.map((c) => Math.round(c.distanceM))).toEqual([300]);
    });

    describe('early split of a silent chunk (halves start after 3-3.5 s, the original keeps running)', () => {
      /** 2 km north, one 2-point piece: splittable into [0, 1 km] and [1 km, 2 km]. Stops at 500 m and 1500 m. */
      const twoKm = (id = 'early') => makeRoute([atRoute(0), atRoute(2_000)], { id });
      type Part = 'full' | 'a' | 'b';
      const partOf = (q: string, route: RouteCandidate): Part => {
        const start = q.includes(key5(route.points[0]));
        const end = q.includes(key5(route.points.at(-1)!));
        return start && end ? 'full' : end ? 'b' : 'a';
      };
      const dataFor = (part: Part) => ({
        elements: [...(part !== 'b' ? stopAtNorth(500, 6001) : []), ...(part !== 'a' ? stopAtNorth(1_500, 6002) : [])],
      });
      /** Fetcher answering each part after its delay (ms); records the parts asked for. */
      function delayed(route: RouteCandidate, delays: Record<Part, number>) {
        const asked: Part[] = [];
        const fetcher = vi.fn<OverpassFetcher>((q) => {
          const part = partOf(q, route);
          asked.push(part);
          return new Promise((resolve) => setTimeout(() => resolve(dataFor(part)), delays[part]));
        });
        return { fetcher, asked };
      }

      it('coverage propagates through a half that failed and was split again (no wait for the hung original)', async () => {
        useClock();
        const route = twoKm();
        const start = key5(route.points[0]);
        const end = key5(route.points.at(-1)!);
        let endHalves = 0;
        const fetcher = vi.fn<OverpassFetcher>((q) => {
          const hasStart = q.includes(start);
          const hasEnd = q.includes(end);
          if (hasStart && hasEnd) return new Promise(() => {}); // the original hangs
          if (hasEnd && endHalves++ === 0) {
            // Half b times out quickly; its quarters answer.
            return new Promise((_, reject) => setTimeout(() => reject(new UpstreamError('Overpass did not answer within 7 s', 'Overpass', undefined, 'TIMEOUT')), 500));
          }
          return new Promise((resolve) => setTimeout(() => resolve(dataFor('full')), 300));
        });
        const res = await timed(addTrafficControls([route], { fetcher }));
        expect(res.value).toBeUndefined();
        expect(res.elapsedMs).toBeLessThan(5_000); // was: the 6 s soft deadline
        expect(route.trafficControls?.map((c) => Math.round(c.distanceM))).toEqual([500, 1_500]);
        expect(route.trafficControlsUnknownSpans).toBeUndefined();
      });

      it('a chunk silent past 3 s gets its halves; their lights arrive within the budget', async () => {
        useClock();
        const route = twoKm();
        const { fetcher, asked } = delayed(route, { full: 7_000, a: 1_500, b: 1_500 });
        const res = await timed(addTrafficControls([route], { fetcher }));
        expect(res.value).toBeUndefined();
        expect(res.elapsedMs).toBeGreaterThanOrEqual(4_500);
        expect(res.elapsedMs).toBeLessThanOrEqual(4_700); // 3 s of silence + 1.5 s halves (was: nothing at the 6 s deadline)
        expect(asked).toEqual(['full', 'a', 'b']);
        expect(route.trafficControls?.map((c) => Math.round(c.distanceM))).toEqual([500, 1_500]);
        expect(route.trafficControlsUnknownSpans).toBeUndefined();
        // The original still finishes in the background and fills the cache; no other call is made.
        await vi.advanceTimersByTimeAsync(3_000);
        expect(fetcher).toHaveBeenCalledTimes(3);
        expect(trafficControlsCacheStats().entries).toBe(3);
      });

      it('an original answering at 2.9 s starts no halves', async () => {
        useClock();
        const route = twoKm();
        const { fetcher } = delayed(route, { full: 2_900, a: 100, b: 100 });
        const res = await timed(addTrafficControls([route], { fetcher }));
        expect(res.value).toBeUndefined();
        expect(res.elapsedMs).toBeLessThanOrEqual(3_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(route.trafficControls).toHaveLength(2);
      });

      it('an original answering after its halves started wins; halves only fill the cache, nothing is counted twice', async () => {
        useClock();
        const route = twoKm();
        const { fetcher } = delayed(route, { full: 3_400, a: 1_500, b: 1_500 });
        const res = await timed(addTrafficControls([route], { fetcher }));
        expect(res.value).toBeUndefined();
        expect(res.elapsedMs).toBeLessThanOrEqual(3_500); // did not wait for the halves
        expect(route.trafficControls?.map((c) => Math.round(c.distanceM))).toEqual([500, 1_500]);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(fetcher).toHaveBeenCalledTimes(3);
        expect(trafficControlsCacheStats().entries).toBe(3); // original + both halves, overlapping corridors
        // A repeat is served from the cache with each light once.
        const again = twoKm('again');
        expect(await addTrafficControls([again], { fetcher })).toBeUndefined();
        expect(fetcher).toHaveBeenCalledTimes(3);
        expect(again.trafficControls?.map((c) => Math.round(c.distanceM))).toEqual([500, 1_500]);
      });

      it('a later time-out of the original does not split it a second time', async () => {
        useClock();
        const route = twoKm();
        let n = 0;
        const fetcher = vi.fn<OverpassFetcher>((q) => {
          const part = partOf(q, route);
          const i = n++;
          return new Promise((resolve, reject) =>
            setTimeout(
              () => (i === 0 ? reject(new UpstreamError('Overpass did not answer within 7 s', 'Overpass', undefined, 'TIMEOUT')) : resolve(dataFor(part))),
              i === 0 ? 4_000 : 2_000,
            ),
          );
        });
        const res = await timed(addTrafficControls([route], { fetcher }));
        expect(res.value).toBeUndefined();
        expect(route.trafficControls).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fetcher).toHaveBeenCalledTimes(3);
      });

      it('respects the split budget: with three silent chunks only two are split (4 extra calls)', async () => {
        useClock();
        const route = zigzagRoute(220, 60, { id: 'three' }); // 3 chunks
        let n = 0;
        // The three originals hang; halves answer in 500 ms.
        const fetcher = vi.fn<OverpassFetcher>(() => {
          const i = n++;
          return new Promise((resolve) => setTimeout(() => resolve({ elements: [] }), i < 3 ? 20_000 : 500));
        });
        const res = await timed(addTrafficControls([route], { fetcher }));
        expect(fetcher).toHaveBeenCalledTimes(7);
        // Two chunks covered by halves, the third still unknown at the 6 s deadline.
        expect(res.value).toBe(TRAFFIC_CONTROLS_PARTIAL_WARNING);
        expect(res.elapsedMs).toBeGreaterThanOrEqual(5_900);
        expect(route.trafficControls).toEqual([]);
        expect(route.trafficControlsUnknownSpans).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(fetcher).toHaveBeenCalledTimes(7);
      });

      it('no early split while every endpoint is cooling down (the stale-strike probe hangs alone)', async () => {
        useClock();
        let phase = 1;
        const counts = mockOverpass((host) =>
          phase === 1 ? (host === 'overpass-api.de' ? { delayMs: 0, status: 502, text: 'Bad Gateway' } : 'dns-fail') : 'hang',
        );
        expect((await timed(addTrafficControls([makeRoute([atRoute(0), atRoute(600)], { id: 'r1' })]))).value).toBe(TRAFFIC_CONTROLS_WARNING);
        await vi.advanceTimersByTimeAsync(3_000);
        phase = 2;
        const before = total(counts);
        const res = await timed(addTrafficControls([twoKm()]));
        expect(res.value).toBe(TRAFFIC_CONTROLS_WARNING);
        expect(total(counts) - before).toBe(1); // only the probe
      });

      it('with the real fetcher: no early split while every usable mirror already runs two calls', async () => {
        useClock();
        // Only .fr works (the others fail at once) and it hangs: two chunks (head + destination tail) fill its two slots.
        const counts = mockOverpass((host) => (host === 'overpass.openstreetmap.fr' ? 'hang' : 'dns-fail'));
        const res = await timed(addTrafficControls([wiggleRoute(50)]));
        expect(res.value).toBe(TRAFFIC_CONTROLS_WARNING);
        expect(counts['overpass.openstreetmap.fr']).toBe(2); // no halves piled on top
      });

      it('with the real fetcher: one hanging chunk gets its halves; a half still waiting for its pacing slot is dropped when the original wins', async () => {
        useClock();
        // Only .fr works. The original answers at 3.5 s; the halves would go out at 3 s and 4 s (1 s pacing).
        const counts = mockOverpass((host, n) =>
          host === 'overpass.openstreetmap.fr' ? { delayMs: n === 1 ? 3_500 : 1_000, body: { elements: stopAtNorth(500, 6001) } } : 'dns-fail',
        );
        const route = twoKm();
        const res = await timed(addTrafficControls([route]));
        expect(res.value).toBeUndefined();
        expect(res.elapsedMs).toBeLessThanOrEqual(3_600);
        expect(route.trafficControls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(counts['overpass.openstreetmap.fr']).toBe(2); // the original + the half already sent; the second never left
        const fr = overpassEndpointStatus().find((e) => e.url.includes('openstreetmap.fr'))!;
        expect(fr).toMatchObject({ state: 'closed', slowStrikes: 0 }); // dropping an unsent half is not a strike
      });

      it('the early-split trigger stays at its 3 s floor for a fast mirror', async () => {
        useClock();
        mockOverpass((host) => (host === 'overpass.openstreetmap.fr' ? { delayMs: 400, body: { elements: [] } } : 'dns-fail'));
        await timed(addTrafficControls([twoKm()]));
        expect(earlySplitDelayMs()).toBe(3_000);
      });

      it('with the real fetcher: the early-split trigger adapts to a mirror that is normally slow (max 3.5 s)', async () => {
        useClock();
        // Only .fr works and it normally answers in ~2.8 s: a 3.4 s answer is not "silent", so no halves go out.
        const counts = mockOverpass((host, n) => (host === 'overpass.openstreetmap.fr' ? { delayMs: n === 1 ? 2_800 : 3_400, body: { elements: [] } } : 'dns-fail'));
        expect(earlySplitDelayMs()).toBe(3_000); // nothing measured yet: the floor
        await timed(addTrafficControls([twoKm()]));
        expect(earlySplitDelayMs()).toBe(3_500);
        const other = makeRoute([atRoute(10_000), atRoute(12_000)], { id: 'other' });
        const res = await timed(addTrafficControls([other]));
        expect(res.value).toBeUndefined();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(counts['overpass.openstreetmap.fr']).toBe(2); // one call per request, no halves
      });

      it('no early split for chunks the response no longer waits for', async () => {
        useClock();
        // (a) The stage ended (2 s budget) while the original is still in flight: it finishes in the background, unsplit.
        const route = twoKm();
        const { fetcher } = delayed(route, { full: 9_000, a: 100, b: 100 });
        const res = await timed(addTrafficControls([route], { fetcher, deadlineMs: 2_000, softDeadlineMs: 2_000 }));
        expect(res.value).toBe(TRAFFIC_CONTROLS_WARNING);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fetcher).toHaveBeenCalledTimes(1);

        // (b) A time-out with too little budget left: its halves are background work; silent halves are not split again.
        const other = makeRoute([atRoute(10_000), atRoute(12_000)], { id: 'other' }); // away from (a)'s cached corridor
        let n = 0;
        const late = vi.fn<OverpassFetcher>(() => {
          const i = n++;
          return new Promise((resolve, reject) =>
            setTimeout(
              () => (i === 0 ? reject(new UpstreamError('Overpass did not answer within 7 s', 'Overpass', undefined, 'TIMEOUT')) : resolve({ elements: [] })),
              i === 0 ? 2_900 : 6_000,
            ),
          );
        });
        const res2 = await timed(addTrafficControls([other], { fetcher: late, softDeadlineMs: 4_000 }));
        expect(res2.value).toBe(TRAFFIC_CONTROLS_WARNING);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(late).toHaveBeenCalledTimes(3); // the original + its two background halves, nothing more
        expect(trafficControlsCacheStats().entries).toBe(3); // (a)'s late original + (b)'s two halves
      });
    });
  });

  describe('circuit breaker: one heavy query never blanks the next requests', () => {
    it('a single time-out is a strike, not a cool-down: the next request still uses that endpoint', async () => {
      useClock();
      // .fr hangs past the 7 s request time-out; the other two fail DNS.
      let frHangs = true;
      const counts = mockOverpass((host) => (host === 'overpass.openstreetmap.fr' ? (frHangs ? 'hang' : { delayMs: 300, body: stopOnRoute(300) }) : 'dns-fail'));
      const r1 = makeRoute([atRoute(0), atRoute(600)], { id: 'r1' });
      const first = await timed(addTrafficControls([r1]));
      expect(first.value).toBe(TRAFFIC_CONTROLS_WARNING);
      await vi.advanceTimersByTimeAsync(2_000); // the 7 s time-out lands after the response
      expect(overpassEndpointStatus()[0]).toMatchObject({ blocked: false, slowStrikes: 1 });
      frHangs = false;
      const r2 = makeRoute([atRoute(0), atRoute(600)], { id: 'r2' });
      expect((await timed(addTrafficControls([r2]))).value).toBeUndefined();
      expect(r2.trafficControls).toHaveLength(1);
      expect(counts['overpass.openstreetmap.fr']).toBeGreaterThanOrEqual(2);
    });

    it('when every endpoint has a single stale strike, the next request probes one instead of failing at once', async () => {
      useClock();
      let healthy = false;
      mockOverpass((host) => (healthy ? { delayMs: 200, body: stopOnRoute(300) } : host === 'overpass-api.de' ? { delayMs: 0, status: 502, text: 'Bad Gateway' } : 'dns-fail'));
      const r1 = makeRoute([atRoute(0), atRoute(600)], { id: 'r1' });
      expect((await timed(addTrafficControls([r1]))).value).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(overpassEndpointStatus().every((e) => e.blocked)).toBe(true);
      healthy = true;
      // Right away: still all blocked (real outages keep their cool-down).
      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/cool-down/i);
      await vi.advanceTimersByTimeAsync(3_000);
      const r2 = makeRoute([atRoute(0), atRoute(600)], { id: 'r2' });
      expect((await timed(addTrafficControls([r2]))).value).toBeUndefined();
      expect(r2.trafficControls).toHaveLength(1);
      expect(overpassEndpointStatus().filter((e) => !e.blocked).length).toBeGreaterThanOrEqual(1);
    });

    it('strikes far apart are not "in a row": an old time-out is forgotten', async () => {
      useClock();
      const remark = 'runtime error: Query timed out in "query" at line 3 after 8 seconds.';
      mockOverpass((host) => (host === 'overpass.openstreetmap.fr' ? { delayMs: 0, body: { elements: [], remark } } : 'dns-fail'));
      const fail = () => timed(defaultOverpassFetcher('[out:json];out;').then(() => 'ok', (e: unknown) => (e as UpstreamError).providerCode));
      expect((await fail()).value).toBe('REMARK');
      expect(overpassEndpointStatus()[0]).toMatchObject({ blocked: false, slowStrikes: 1 });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect((await fail()).value).toBe('REMARK');
      expect(overpassEndpointStatus()[0]).toMatchObject({ blocked: false, slowStrikes: 1 });
    });

    it('only one early probe runs at a time across all endpoints', async () => {
      useClock();
      let healthy = false;
      const counts = mockOverpass(() => (healthy ? { delayMs: 1_000, body: { elements: [] } } : { delayMs: 0, status: 503, text: 'busy' }));
      await timed(defaultOverpassFetcher('[out:json];out;').catch(() => undefined));
      expect(overpassEndpointStatus().every((e) => e.blocked)).toBe(true);
      await vi.advanceTimersByTimeAsync(3_500);
      healthy = true;
      const before = Object.values(counts).reduce((a, b) => a + b, 0);
      const calls = [0, 1, 2].map((i) => defaultOverpassFetcher(`[out:json];out; // ${i}`).then(() => 'ok', (e: unknown) => (e as UpstreamError).providerCode));
      const results = (await timed(Promise.all(calls))).value;
      expect(Object.values(counts).reduce((a, b) => a + b, 0) - before).toBe(1);
      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(results.filter((r) => r === 'ALL_BLOCKED')).toHaveLength(2);
    });

    it('a 429 is never probed early', async () => {
      useClock();
      mockOverpass(() => ({ delayMs: 0, status: 429, text: 'Too Many Requests' }));
      const failed = await timed(defaultOverpassFetcher('[out:json];out;').catch((e: unknown) => e));
      expect(failed.value).toBeInstanceOf(UpstreamError);
      expect(overpassEndpointStatus().every((e) => e.blocked)).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/cool-down/i);
    });
  });

  describe('circuit breaker (per endpoint)', () => {
    it('falls back from primary to mirror on HTTP 429, and only the failing endpoint is blocked', async () => {
      const route = makeRoute([atRoute(0), atRoute(600)]);
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonResponse({ error: 'rate limited' }, 429))
        .mockResolvedValueOnce(jsonResponse(stopOnRoute(300), 200));
      expect(await addTrafficControls([route])).toBeUndefined();
      expect(String(fetchSpy.mock.calls[0][0])).toContain('overpass.openstreetmap.fr');
      expect(String(fetchSpy.mock.calls[1][0])).toContain('overpass-api.de');
      expect(route.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign' })]);
      const status = overpassEndpointStatus();
      expect(status[0].blocked).toBe(true);
      expect(status[1].blocked).toBe(false);
    });

    it('trips every breaker when all endpoints fail (429/504/unreachable), so the next call does not fetch', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonResponse({}, 429))
        .mockResolvedValueOnce(new Response('Gateway Timeout', { status: 504 }))
        .mockRejectedValueOnce(new TypeError('fetch failed'));
      const route1 = makeRoute([atRoute(0), atRoute(600)], { id: 'r1' });
      expect(await addTrafficControls([route1])).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(overpassEndpointStatus().every((e) => e.blocked)).toBe(true);

      const route2 = makeRoute([atRoute(1000), atRoute(1600)], { id: 'r2' });
      expect(await addTrafficControls([route2])).toBe(TRAFFIC_CONTROLS_WARNING);
      await expect(defaultOverpassFetcher('[out:json];out;')).rejects.toThrow(/cool-down/i);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it('sets trafficControls = undefined with one warning on fetcher failure or deadline', async () => {
      const r1 = makeRoute([atRoute(0), atRoute(500)], { id: 'fail-route' });
      expect(await addTrafficControls([r1], { fetcher: async () => Promise.reject(new Error('Overpass exploded')) })).toBe(
        TRAFFIC_CONTROLS_WARNING,
      );
      expect(r1.trafficControls).toBeUndefined();

      const r2 = makeRoute([atRoute(0), atRoute(800)], { id: 'timeout-route' });
      const slowFetcher: OverpassFetcher = (_query, signal) =>
        new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      expect(await addTrafficControls([r2], { fetcher: slowFetcher, deadlineMs: 10 })).toBe(TRAFFIC_CONTROLS_WARNING);
      expect(r2.trafficControls).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Cross-street names for approach-mounted stop signs and yields
  // -------------------------------------------------------------------------

  describe('cross-street fallback for approach-mounted stops and yields', () => {
    const CROSS_NAME = 'North Oak Avenue';

    /**
     * Route heads north. The route way (id 100) has a start (id 1, 0 m), the control node (id 2, 300 m),
     * a junction node (id 3, `300 + aheadM`) shared with a crossing east-west way (id 101) and an end (id 4, 600 m).
     * The control node itself belongs to the route way only (an "approach-mounted" sign).
     * `behindM` adds a second junction (id 5) that many metres BEFORE the control node with its own crossing way.
     */
    function crossFixture(
      opts: {
        controlTags?: Record<string, string>;
        aheadM?: number;
        behindM?: number;
        reversed?: boolean;
        crossTags?: Record<string, string>;
      } = {},
    ) {
      const { controlTags = { highway: 'stop' }, aheadM = 8, behindM, reversed = false, crossTags = { highway: 'residential', name: CROSS_NAME } } = opts;
      const entries = [
        { id: 1, d: 0 },
        { id: 2, d: 300 },
        { id: 3, d: 300 + aheadM },
        { id: 4, d: 600 },
        ...(behindM !== undefined ? [{ id: 5, d: 300 - behindM }] : []),
      ].sort((a, b) => a.d - b.d);
      if (reversed) entries.reverse();
      const routeWay = makeWay(
        100,
        entries.map((e) => e.id),
        entries.map((e) => atRoute(e.d)),
        { highway: 'secondary', name: 'Middlefield Road' },
      );
      const crossAt = (id: number, wayId: number, d: number, tags: Record<string, string>) =>
        makeWay(wayId, [id * 10, id, id * 10 + 1], [atRoute(d, 0, -80), atRoute(d), atRoute(d, 0, 80)], tags);
      const ways = [routeWay, crossAt(3, 101, 300 + aheadM, crossTags)];
      if (behindM !== undefined) ways.push(crossAt(5, 102, 300 - behindM, { highway: 'residential', name: 'Behind Street' }));
      const nodes = [makeNode(2, atRoute(300), controlTags)];
      const route = makeRoute([atRoute(0), atRoute(1000)]);
      return { route, nodes, ways };
    }

    it('names the crossing street from its shortened `name` for a stop 8 m before the junction', () => {
      const { route, nodes, ways } = crossFixture();
      const controls = matchControls(route, nodes, ways);
      expect(controls).toHaveLength(1);
      expect(controls[0]).toMatchObject({ kind: 'stop-sign', crossStreet: 'N Oak Ave' });
      expect(controls[0].distanceM).toBeCloseTo(300, 0);
    });

    it('falls back to the normalized `ref` when the crossing street has no name', () => {
      const { route, nodes, ways } = crossFixture({ crossTags: { highway: 'secondary', ref: 'CA 82' } });
      expect(matchControls(route, nodes, ways)).toEqual([expect.objectContaining({ kind: 'stop-sign', crossStreet: 'CA-82' })]);
    });

    it.each([
      ['yield (give_way)', { highway: 'give_way' }, 'yield'],
      ['all-way stop (stop=all)', { highway: 'stop', stop: 'all' }, 'all-way-stop'],
    ] as const)('names the crossing street for a %s 8 m before the junction', (_label, controlTags, kind) => {
      const { route, nodes, ways } = crossFixture({ controlTags: { ...controlTags } });
      const controls = matchControls(route, nodes, ways);
      expect(controls).toHaveLength(1);
      expect(controls[0]).toMatchObject({ kind, crossStreet: 'N Oak Ave' });
    });

    it('leaves a stop unnamed when the nearest junction is 35 m ahead (beyond the 30 m walk)', () => {
      const { route, nodes, ways } = crossFixture({ aheadM: 35 });
      const controls = matchControls(route, nodes, ways);
      expect(controls).toHaveLength(1);
      expect(controls[0].kind).toBe('stop-sign');
      expect(controls[0].crossStreet).toBeUndefined();
      expect(controls[0]).not.toHaveProperty('crossStreet');
    });

    it('still names the street for a junction just inside the limit (28 m ahead)', () => {
      const { route, nodes, ways } = crossFixture({ aheadM: 28 });
      expect(matchControls(route, nodes, ways)[0].crossStreet).toBe('N Oak Ave');
    });

    it('does not use a junction BEHIND the stop node (8 m back, nothing within 30 m ahead)', () => {
      // aheadM 400 puts the "ahead" junction (id 3) beyond the end of the walk; the only nearby junction is id 5, 8 m behind.
      const { route, nodes, ways } = crossFixture({ aheadM: 250, behindM: 8 });
      const controls = matchControls(route, nodes, ways);
      expect(controls).toHaveLength(1);
      expect(controls[0].kind).toBe('stop-sign');
      expect(controls[0].crossStreet).toBeUndefined();
    });

    it('picks the junction ahead (not the one behind) when both are within 30 m', () => {
      const { route, nodes, ways } = crossFixture({ aheadM: 8, behindM: 5 });
      expect(matchControls(route, nodes, ways)[0].crossStreet).toBe('N Oak Ave');
    });

    describe('reversed way geometry (travelAlongWay = backward)', () => {
      it('walks in the direction of travel and picks the junction ahead', () => {
        const { route, nodes, ways } = crossFixture({ reversed: true });
        // The way's vertices run south-to-north reversed: index decreases along the route.
        expect(ways[0].geometry![0].lat).toBeGreaterThan(ways[0].geometry!.at(-1)!.lat);
        expect(matchControls(route, nodes, ways)).toEqual([expect.objectContaining({ kind: 'stop-sign', crossStreet: 'N Oak Ave' })]);
      });

      it('ignores a junction behind and still finds the one ahead', () => {
        const { route, nodes, ways } = crossFixture({ reversed: true, aheadM: 8, behindM: 5 });
        expect(matchControls(route, nodes, ways)[0].crossStreet).toBe('N Oak Ave');
      });

      it('does not use a junction behind when nothing is ahead within 30 m', () => {
        const { route, nodes, ways } = crossFixture({ reversed: true, aheadM: 250, behindM: 8 });
        const controls = matchControls(route, nodes, ways);
        expect(controls).toHaveLength(1);
        expect(controls[0].crossStreet).toBeUndefined();
      });

      it('leaves a yield unnamed when the only junction ahead is 35 m away', () => {
        const { route, nodes, ways } = crossFixture({ reversed: true, aheadM: 35, controlTags: { highway: 'give_way' } });
        const controls = matchControls(route, nodes, ways);
        expect(controls).toHaveLength(1);
        expect(controls[0]).toMatchObject({ kind: 'yield' });
        expect(controls[0].crossStreet).toBeUndefined();
      });
    });

    describe('end-to-end through parseOverpassResponse / addTrafficControls', () => {
      // A long route way (vertices every ~100 m, plus the stop at 300 m and a junction at 308 m)
      // crossed by a long way that has NO control nodes of its own.
      const distances = [0, 100, 200, 300, 308, 400, 500, 600, 700, 800, 900, 1000];
      const ids = distances.map((_, i) => i + 1); // stop = id 4 (300 m), junction = id 5 (308 m), far vertex = id 9 (700 m)
      const longRouteWay = () => makeWay(100, ids, distances.map((d) => atRoute(d)), { highway: 'secondary', name: 'Middlefield Road' });
      const longCrossWay = () =>
        makeWay(
          101,
          [21, 22, 5, 23, 24],
          [-300, -100, 0, 100, 300].map((off) => atRoute(308, 0, off)),
          { highway: 'residential', name: CROSS_NAME, ref: 'CA 82', surface: 'asphalt' },
        );
      const stopNode = () => makeNode(4, atRoute(300), { highway: 'stop' });
      const route = () => makeRoute([atRoute(0), atRoute(1000)]);

      it('retains the junction and trims the crossing way around it, keeping name and ref', () => {
        const parsed = parseOverpassResponse({ elements: [stopNode(), longRouteWay(), longCrossWay()] });
        const cross = parsed.ways.find((w) => w.id === 101);
        expect(cross).toBeDefined();
        expect(cross!.nodes).toEqual([22, 5, 23]); // trimmed from 5 vertices around junction id 5
        expect(cross!.geometry).toHaveLength(3);
        expect(cross!.tags).toEqual({ highway: 'residential', name: CROSS_NAME, ref: 'CA 82' });
        const routeWay = parsed.ways.find((w) => w.id === 100)!;
        expect(routeWay.geometry!.length).toBeLessThan(distances.length);
        expect(routeWay.nodes).toContain(4);
        expect(routeWay.nodes).toContain(5);

        const controls = matchControls(route(), parsed.nodes, parsed.ways);
        expect(controls).toEqual([expect.objectContaining({ kind: 'stop-sign', crossStreet: 'N Oak Ave' })]);
      });

      it('drops a crossing way whose junction is farther than 30 m from any stop', () => {
        const farCross = makeWay(103, [31, 9, 32], [atRoute(700, 0, -200), atRoute(700), atRoute(700, 0, 200)], {
          highway: 'residential',
          name: 'Far Street',
        });
        const parsed = parseOverpassResponse({ elements: [stopNode(), longRouteWay(), longCrossWay(), farCross] });
        expect(parsed.ways.some((w) => w.id === 103)).toBe(false);
        expect(parsed.ways.some((w) => w.id === 101)).toBe(true);
      });

      it('does not retain junctions for signal-only nodes (no stop/yield nodes -> no junction walk)', () => {
        const signal = makeNode(4, atRoute(300), { highway: 'traffic_signals' });
        const parsed = parseOverpassResponse({ elements: [signal, longRouteWay(), longCrossWay()] });
        expect(parsed.ways.some((w) => w.id === 101)).toBe(false);
      });

      it('addTrafficControls (mocked fetcher) attaches the cross street to the stop', async () => {
        const r = route();
        const fetcher = vi.fn<OverpassFetcher>(async () => ({ elements: [stopNode(), longRouteWay(), longCrossWay()] }));
        expect(await addTrafficControls([r], { fetcher })).toBeUndefined();
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(r.trafficControls).toEqual([expect.objectContaining({ kind: 'stop-sign', crossStreet: 'N Oak Ave' })]);
      });

      it('addTrafficControls leaves a yield with no nearby junction unnamed', async () => {
        const r = route();
        const yieldNode = makeNode(4, atRoute(300), { highway: 'give_way' });
        const fetcher: OverpassFetcher = async () => ({ elements: [yieldNode, longRouteWay()] });
        expect(await addTrafficControls([r], { fetcher })).toBeUndefined();
        expect(r.trafficControls).toHaveLength(1);
        expect(r.trafficControls![0].kind).toBe('yield');
        expect(r.trafficControls![0].crossStreet).toBeUndefined();
      });
    });

    describe('edge cases', () => {
      it('an unnamed driveway 5 m ahead does not mask a named cross street 15 m ahead', () => {
        const route = makeRoute([atRoute(0), atRoute(1000)]);
        const routeWay = makeWay(100, [1, 2, 3, 4, 5], [atRoute(0), atRoute(300), atRoute(305), atRoute(315), atRoute(600)], {
          highway: 'secondary',
          name: 'Middlefield Road',
        });
        const driveway = makeWay(110, [30, 3, 31], [atRoute(305, 0, -20), atRoute(305), atRoute(305, 0, 20)], { highway: 'service', service: 'driveway' });
        const named = makeWay(111, [40, 4, 41], [atRoute(315, 0, -80), atRoute(315), atRoute(315, 0, 80)], { highway: 'residential', name: CROSS_NAME });
        const controls = matchControls(route, [makeNode(2, atRoute(300), { highway: 'stop' })], [routeWay, driveway, named]);
        expect(controls).toEqual([expect.objectContaining({ kind: 'stop-sign', crossStreet: 'N Oak Ave' })]);
      });

      it('prefers a named non-service cross street over a named service road at the same junction', () => {
        const route = makeRoute([atRoute(0), atRoute(1000)]);
        const routeWay = makeWay(100, [1, 2, 3, 4], [atRoute(0), atRoute(300), atRoute(308), atRoute(600)], { highway: 'secondary' });
        const service = makeWay(110, [30, 3, 31], [atRoute(308, 0, -20), atRoute(308), atRoute(308, 0, 20)], { highway: 'service', name: 'Mall Drive' });
        const named = makeWay(111, [40, 3, 41], [atRoute(308, 0, -80), atRoute(308), atRoute(308, 0, 80)], { highway: 'residential', name: CROSS_NAME });
        const controls = matchControls(route, [makeNode(2, atRoute(300), { highway: 'stop' })], [routeWay, service, named]);
        expect(controls[0].crossStreet).toBe('N Oak Ave');
      });

      it('does not mistake a collinear continuing way (<= 35 deg) at a split node for a cross street, and keeps walking onto it', () => {
        const route = makeRoute([atRoute(0), atRoute(1000)]);
        // Way A ends at the split node (id 3, 310 m); way B continues straight north and meets the real cross street at 325 m (25 m from the stop).
        const wayA = makeWay(100, [1, 2, 3], [atRoute(0), atRoute(300), atRoute(310)], { highway: 'secondary', name: 'Middlefield Road' });
        const wayB = makeWay(120, [3, 6, 5], [atRoute(310), atRoute(325), atRoute(600)], { highway: 'secondary', name: 'Continuing Boulevard' });
        const cross = makeWay(121, [60, 6, 61], [atRoute(325, 0, -80), atRoute(325), atRoute(325, 0, 80)], { highway: 'residential', name: CROSS_NAME });
        const controls = matchControls(route, [makeNode(2, atRoute(300), { highway: 'stop' })], [wayA, wayB, cross]);
        expect(controls).toHaveLength(1);
        expect(controls[0].crossStreet).toBe('N Oak Ave');
      });

      it('a collinear continuation alone (no cross street within 30 m) leaves the stop unnamed', () => {
        const route = makeRoute([atRoute(0), atRoute(1000)]);
        const wayA = makeWay(100, [1, 2, 3], [atRoute(0), atRoute(300), atRoute(310)], { highway: 'secondary', name: 'Middlefield Road' });
        const wayB = makeWay(120, [3, 5], [atRoute(310), atRoute(600)], { highway: 'secondary', name: 'Continuing Boulevard' });
        const controls = matchControls(route, [makeNode(2, atRoute(300), { highway: 'stop' })], [wayA, wayB]);
        expect(controls).toHaveLength(1);
        expect(controls[0].crossStreet).toBeUndefined();
      });

      it('queries ways around stop/give_way nodes so crossing ways at nearby junctions are returned', () => {
        const query = buildOverpassQuery([atRoute(0), atRoute(100)]);
        // Pre-filtered crossing selectors keep unmarked crosswalks out of `.n`.
        expect(query).toContain('node["highway"="traffic_signals"](around:43,');
        expect(query).toContain('node["highway"~"^(stop|give_way)$"](around:25,');
        expect(query).toContain('node["highway"="crossing"]["crossing"="traffic_signals"](around:25,');
        expect(query).toContain('node["highway"="crossing"]["crossing:signals"="yes"](around:25,');
        expect(query).toContain('node.c["highway"~"^(stop|give_way)$"]->.p;');
        expect(query).toContain('way(bn.c)');
        // Only named/ref'd ways come back from a single combined around-clause (unnamed ones can't name a cross street).
        expect(query.match(/way\(around\.p:35\)/g)).toHaveLength(1);
        expect(query).toMatch(/way\(around\.p:35\)\["highway"\]\["highway"!~[^;]+\(if: is_tag\("name"\) \|\| is_tag\("ref"\)\);/);
      });

      // ---- Regressions from the Haiku server tester -------------------------------------------------------
      const crossAtD = (nodeId: number, wayId: number, d: number, tags: Record<string, string>) =>
        makeWay(wayId, [nodeId * 10, nodeId, nodeId * 10 + 1], [atRoute(d, 0, -80), atRoute(d), atRoute(d, 0, 80)], tags);

      it('duplicated parallel ways near a stop parse in linear time (was exponential: k=3 took ~20 s)', () => {
        const elements: unknown[] = [{ type: 'node', id: 1, lat: atRoute(0).lat, lon: atRoute(0).lng, tags: { highway: 'stop' } }];
        let wayId = 1000;
        for (let seg = 0; seg < 15; seg++) {
          for (let k = 0; k < 5; k++) {
            const a = atRoute(seg * 2);
            const b = atRoute(seg * 2 + 2);
            elements.push({ type: 'way', id: wayId++, nodes: [seg + 1, seg + 2], geometry: [{ lat: a.lat, lon: a.lng }, { lat: b.lat, lon: b.lng }], tags: { highway: 'residential' } });
          }
        }
        const t0 = performance.now();
        parseOverpassResponse({ elements });
        expect(performance.now() - t0).toBeLessThan(1_000);
      });

      it('walks past a named driveway to the real street, and falls back to the driveway only if nothing else', () => {
        const routeWay = makeWay(100, [1, 2, 3, 6, 4], [atRoute(0), atRoute(300), atRoute(305), atRoute(315), atRoute(600)], {
          highway: 'secondary',
          name: 'Middlefield Road',
        });
        const nodes = [makeNode(2, atRoute(300), { highway: 'stop' })];
        const route = makeRoute([atRoute(0), atRoute(1000)]);
        const service = crossAtD(3, 101, 305, { highway: 'service', name: 'Mall Driveway' });
        const street = crossAtD(6, 102, 315, { highway: 'residential', name: 'East Oak Avenue' });
        expect(matchControls(route, nodes, [routeWay, service, street])[0].crossStreet).toBe('E Oak Ave');
        expect(matchControls(route, nodes, [routeWay, service])[0].crossStreet).toBe('Mall Driveway');
      });

      it('never names the route’s own street (a same-named piece bending away at a split)', () => {
        const a = makeWay(100, [1, 2, 3], [atRoute(0), atRoute(300), atRoute(308)], { highway: 'secondary', name: 'Middlefield Road' });
        const bend = makeWay(103, [3, 7], [atRoute(308), destination(atRoute(308), 60, 100)], { highway: 'secondary', name: 'Middlefield Road' });
        const nodes = [makeNode(2, atRoute(300), { highway: 'stop' })];
        const route = makeRoute([atRoute(0), atRoute(1000)]);
        expect(matchControls(route, nodes, [a, bend])[0]?.crossStreet).not.toBe('Middlefield Rd');
      });

      it('an unnamed stub on the stop node does not block naming from the junction ahead', () => {
        const routeWay = makeWay(100, [1, 2, 3, 4], [atRoute(0), atRoute(300), atRoute(312), atRoute(600)], { highway: 'secondary', name: 'Middlefield Road' });
        const stub = crossAtD(2, 104, 300, { highway: 'residential' });
        const street = crossAtD(3, 105, 312, { highway: 'residential', name: 'East Oak Avenue' });
        const nodes = [makeNode(2, atRoute(300), { highway: 'stop', direction: 'forward' })];
        const route = makeRoute([atRoute(0), atRoute(1000)]);
        const c = matchControls(route, nodes, [routeWay, stub, street]);
        if (c.length) expect(c[0].crossStreet).toBe('E Oak Ave');
      });

      it('a duplicated vertex at the crossing way’s end still yields its name', () => {
        const routeWay = makeWay(100, [1, 2, 3, 4], [atRoute(0), atRoute(300), atRoute(308), atRoute(600)], { highway: 'secondary', name: 'Middlefield Road' });
        const cross = makeWay(106, [3, 31, 32], [atRoute(308), atRoute(308), atRoute(308, 0, 80)], { highway: 'residential', name: 'East Oak Avenue' });
        const nodes = [makeNode(2, atRoute(300), { highway: 'stop' })];
        const route = makeRoute([atRoute(0), atRoute(1000)]);
        expect(matchControls(route, nodes, [routeWay, cross])[0].crossStreet).toBe('E Oak Ave');
      });
    });
  });

  afterAll(() => {
    if (Object.keys(latency).length) console.info('[traffic-controls latency, fake clock]', JSON.stringify(latency));
  });
});
