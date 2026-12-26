import { describe, expect, it } from 'vitest';
import { buildDrivePlan } from '../../src/engine/routePlan';
import { scoreRoutes } from '../../src/engine/routeScoring';
import { CIVIC_2020 } from '../../src/shared/fixtures/vehicles';
import { destination, haversineM, pointAtDistance, withCumulativeDistance } from '../../src/shared/geo';
import { DEFAULT_SIGNAL_SETTINGS, signalKey } from '../../src/shared/signals';
import { DEFAULT_STYLE } from '../../src/shared/style';
import type { LatLng, RouteCandidate } from '../../src/shared/types';
import { applySignalEstimates } from './signalEstimates';
import {
  addTrafficControls, controlOsmFeatures, matchControls, parseOverpassResponse, resetTrafficControlsState,
  type OverpassNode, type OverpassWay,
} from './trafficControls';

function route(coords: LatLng[]): RouteCandidate {
  const points = withCumulativeDistance(coords);
  const lengthM = points.at(-1)!.distanceM;
  return {
    id: 'junction', label: 'Junction', flavor: 'eco', dataSource: 'simulated', points, lengthM,
    departureTime: '2026-12-02T17:00:00Z', arrivalTime: '2026-12-02T17:01:00Z',
    travelTimeS: 60, noTrafficTravelTimeS: 60, trafficDelayS: 0, traffic: [], maneuvers: [],
    roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'urban' }],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: 13.4 }],
  };
}

const xy = (x: number, y: number) => destination(destination({ lat: 39.68, lng: -75.73 }, 0, y), 90, x);
const prices = { gasUsdPerGal: 3, dieselUsdPerGal: 4, electricityUsdPerKwh: 0.17 };
const node = (id: number, p: LatLng, tags: Record<string, string> = {}): OverpassNode => ({
  type: 'node', id, lat: p.lat, lon: p.lng, tags: { highway: 'traffic_signals', ...tags },
});
const way = (id: number, nodes: number[], path: LatLng[], tags: Record<string, string> = {}): OverpassWay => ({
  type: 'way', id, nodes, geometry: path.map(({ lat, lng }) => ({ lat, lon: lng })),
  tags: { highway: 'primary', name: 'Library Avenue', oneway: 'yes', ...tags },
});

describe('signals mapped on separate approaches', () => {
  // DE 273 at Library Ave, Newark. Shortened geometry from OpenStreetMap contributors (ODbL).
  // The controls file has only the two inbound halves of DE 72. One ends just short of the junction.
  const south = { lat: 39.684331, lng: -75.736574 };
  const north = { lat: 39.684623, lng: -75.73679 };
  const nodes = [node(2, south), node(6, north)];
  const ways = [
    way(1, [1, 2, 3, 4], [
      { lat: 39.683947, lng: -75.736516 }, south, { lat: 39.684355, lng: -75.736577 }, { lat: 39.684435, lng: -75.736588 },
    ], { ref: 'DE 72;DE 273', lanes: '2' }),
    way(2, [5, 6, 7, 8], [
      { lat: 39.685046, lng: -75.736887 }, north, { lat: 39.684593, lng: -75.736783 }, { lat: 39.684495, lng: -75.736761 },
    ], { name: 'Capitol Trail', ref: 'DE 2;DE 72', lanes: '4' }),
  ];
  const east = { lat: 39.6851, lng: -75.7334 };
  const corner = { lat: 39.68451, lng: -75.73663 };
  const west = { lat: 39.68404, lng: -75.7403 };
  const straight = route([east, corner, west]);
  const turn = route([{ lat: 39.682, lng: -75.73627 }, corner, west]);

  it('counts one light on both alternatives, on the driven road, keeping the actual approach light on the turn', () => {
    const through = matchControls(straight, nodes, ways);
    expect(through).toHaveLength(1);
    expect(through[0]).toMatchObject({ kind: 'signal', crossStreet: 'Library Ave' });
    expect(haversineM(through[0], corner)).toBeLessThan(12);
    expect(haversineM(through[0], pointAtDistance(straight.points, through[0].distanceM))).toBeLessThan(0.1);
    expect(controlOsmFeatures.get(through[0])).toMatchObject({ crossHighway: 'primary', crossLanes: 4 });
    expect(controlOsmFeatures.get(through[0])?.routeHighway).toBeUndefined();
    expect(matchControls(turn, nodes, ways)).toEqual([expect.objectContaining({ ...south, kind: 'signal' })]);
    expect(matchControls(straight, [...nodes].reverse(), [...ways].reverse())).toEqual(through);
    const parsed = parseOverpassResponse({ elements: [...nodes, ...ways] });
    expect(matchControls(straight, parsed.nodes, parsed.ways)).toEqual(through);
  });

  it('tolerates small differences in lane position between provider polylines', () => {
    for (const offset of [-5, -2, 2, 5]) {
      const shifted = route([east, corner, west].map((p) => destination(p, 347, offset)));
      expect(matchControls(shifted, nodes, ways)).toEqual([expect.objectContaining({ kind: 'signal', crossStreet: 'Library Ave' })]);
    }
  });

  it('gives the same result alone, sharing a request with the other route, or reusing the cached corridor', async () => {
    const fetcher = async () => ({ elements: [...nodes, ...ways] });
    const expected = matchControls(straight, nodes, ways);
    const through = { ...straight, id: 'westbound' };
    const turning = { ...turn, id: 'turn' };
    try {
      resetTrafficControlsState();
      await addTrafficControls([turning, through], { fetcher });
      expect(through.trafficControls).toEqual(expected);
      expect(turning.trafficControls).toEqual([expect.objectContaining({ ...south, kind: 'signal' })]);
      const cached = { ...straight };
      await addTrafficControls([cached], { fetcher: async () => { throw new Error('unexpected fetch'); } });
      expect(cached.trafficControls).toEqual(expected);
      resetTrafficControlsState();
      const alone = { ...straight };
      await addTrafficControls([alone], { fetcher });
      expect(alone.trafficControls).toEqual(expected);
    } finally {
      resetTrafficControlsState();
    }
  });

  it('uses the motor signal on a stop line also tagged as a crossing', () => {
    const crossings: Record<string, string>[] = [{ crossing: 'traffic_signals' }, { 'crossing:signals': 'yes' }];
    for (const tags of crossings) {
      expect(matchControls(straight, [nodes[0], node(6, north, tags)], ways)).toHaveLength(1);
    }
  });

  it('passes the recovered light through timing, cues, speed, cost and route scoring', () => {
    const r = { ...straight, trafficControls: matchControls(straight, nodes, ways) };
    applySignalEstimates(r, { featuresByControl: controlOsmFeatures });
    const light = r.trafficControls[0];
    expect(light?.estimate?.waitS).toBeGreaterThan(0);
    const key = signalKey(light);
    const settings = (p: number) => ({ ...DEFAULT_SIGNAL_SETTINGS, overrides: { [key]: p } });
    const green = buildDrivePlan(r, CIVIC_2020, DEFAULT_STYLE, prices, settings(0));
    const red = buildDrivePlan(r, CIVIC_2020, DEFAULT_STYLE, prices, settings(1));
    expect(red.controls).toMatchObject({ signals: 1, expectedRedLights: 1 });
    expect(red.cues.some((c) => c.controlKey === key)).toBe(true);
    expect(red.profile.some((p) => Math.abs(p.distanceM - light.distanceM) < 12 && p.speedMs === 0)).toBe(true);
    expect(red.estimate.liters!).toBeGreaterThan(green.estimate.liters!);
    expect(red.travelTimeS).toBeGreaterThan(green.travelTimeS);
    const [scored] = scoreRoutes([r], CIVIC_2020, DEFAULT_STYLE, prices, settings(1));
    expect(scored.timeS).toBe(red.travelTimeS);
    expect(scored.fuel).toEqual(red.estimate);
  });

  it('does not infer from just one signal, an excluded type, a side street stop, or an outward-facing approach', () => {
    expect(matchControls(straight, nodes.slice(0, 1), ways)).toEqual([]);
    const invalidSignals: Record<string, string>[] = [
      { traffic_signals: 'pedestrian_crossing' }, { traffic_signals: 'emergency' }, { highway: 'stop' },
      { highway: 'give_way' }, { 'traffic_signals:direction': 'backward' },
    ];
    for (const tags of invalidSignals) {
      expect(matchControls(straight, [nodes[0], node(6, north, tags)], ways)).toEqual([]);
    }
    const invalidRoads: Record<string, string>[] = [
      { highway: 'service' }, { highway: 'primary_link' }, { oneway: '-1' }, { name: 'Other Road', ref: 'DE 9' },
      { bridge: 'yes' }, { layer: '1' }, { tunnel: 'yes' },
    ];
    for (const tags of invalidRoads) {
      expect(matchControls(straight, nodes, [ways[0], { ...ways[1], tags: { ...ways[1].tags, ...tags } }])).toEqual([]);
    }
  });

  it('does not invent a stop for a tunnel, motorway, slip turn, or a path that ends before crossing', () => {
    for (const kind of ['motorway', 'tunnel'] as const) {
      const roadSections = [...straight.roadSections.map((s) => ({ ...s, kind }))];
      expect(matchControls({ ...straight, roadSections }, nodes, ways)).toEqual([]);
    }
    const slip = route([east, { lat: 39.68462, lng: -75.73634 }, { lat: 39.6855, lng: -75.73662 }]);
    expect(matchControls(slip, nodes, ways)).toEqual([]);
    expect(matchControls(route([east, { lat: 39.68454, lng: -75.73648 }]), nodes, ways)).toEqual([]);
  });

  it('keeps a real control in preference to an inference and treats a return trip as a separate pass', () => {
    const main = way(3, [10, 11, 12], [east, corner, west], { name: 'Ogletown Road' });
    for (const highway of ['traffic_signals', 'stop', 'give_way']) {
      const direct = node(11, corner, { highway });
      expect(matchControls(straight, [...nodes, direct], [...ways, main])).toEqual(matchControls(straight, [direct], [main]));
    }
    const both = route([east, corner, west, corner, east]);
    const controls = matchControls(both, nodes, ways);
    expect(controls.map((c) => c.kind)).toEqual(['signal', 'signal']);
    expect(controls[1].distanceM - controls[0].distanceM).toBeGreaterThan(500);
  });

  it('keeps the mapped stop line even when it is beyond the first carriageway of a wide junction', () => {
    const point = pointAtDistance(straight.points, haversineM(east, corner) + 43);
    const direct = node(12, point);
    const main = way(3, [10, 11, 12, 13], [east, corner, point, west], { name: 'East Main Street' });
    expect(matchControls(straight, [...nodes, direct], [...ways, main])).toEqual(matchControls(straight, [direct], [main]));
  });

  it('keeps a separate yield 40 m before a light and scores the light', () => {
    const y = pointAtDistance(straight.points, haversineM(east, corner) - 40);
    const main = way(3, [10, 11, 12, 13], [east, y, corner, west], { name: 'Ogletown Road' });
    const trafficControls = matchControls(straight, [...nodes, node(11, y, { highway: 'give_way' })], [...ways, main]);
    expect(trafficControls.map((c) => c.kind)).toEqual(['yield', 'signal']);
    const plan = buildDrivePlan({ ...straight, trafficControls }, CIVIC_2020, DEFAULT_STYLE, prices);
    expect(plan.controls?.signals).toBe(1);
  });

  it('does not put an excluded departure light back in the middle of the junction', () => {
    const start = destination(corner, 80, 25);
    const line = destination(corner, 80, 20);
    const main = way(3, [10, 11, 12, 13], [east, line, corner, west], { name: 'Ogletown Road' });
    const fromLine = route([start, line, corner, west]);
    expect(matchControls(fromLine, [...nodes, node(11, line)], [...ways, main])).toEqual([]);
  });
});

describe('nearby controls on turns and repeated passes', () => {
  const p = xy(0, 0);
  const incoming = way(1, [1, 2], [xy(0, -100), p], { name: 'Oak Street', highway: 'residential' });
  const outgoing = way(2, [3, 2, 4], [xy(-100, 0), p, xy(100, 0)], { name: 'Main Avenue', oneway: 'no' });

  it('uses the approach at a turn even if the route puts the corner a few metres before the control', () => {
    const shifted = route([xy(-5, -100), xy(-5, 0), xy(100, 0)]);
    const roads = [incoming, outgoing];
    for (const highway of ['traffic_signals', 'stop', 'give_way']) {
      const north = node(2, p, { highway, direction: 'N' });
      const east = node(2, p, { highway, direction: 'E' });
      expect(matchControls(shifted, [north], roads)).toEqual([expect.objectContaining({ crossStreet: 'Main Ave' })]);
      expect(matchControls(shifted, [east], roads)).toEqual([]);
    }
  });

  it('falls back to a valid departure signal when a shared one-way road faces the wrong direction', () => {
    const southbound = way(3, [6, 2, 7], [xy(0, 80), p, xy(0, -80)]);
    const east = node(2, p, { direction: 'E' });
    for (const offset of [0, -5]) {
      const turn = route([xy(offset, -80), xy(offset, 0), xy(80, 0)]);
      expect(matchControls(turn, [east], [southbound, outgoing])).toHaveLength(1);
    }
    const passing = { ...southbound, tags: { ...southbound.tags, oneway: 'no' } };
    const shifted = route([xy(-5, -80), xy(-5, 0), xy(80, 0)]);
    expect(matchControls(shifted, [east], [passing, outgoing])).toHaveLength(1);
  });

  it('keeps the stop on a parallel street when turning away from the light behind it', () => {
    // Market St at MLK Blvd, Wilmington. The corner is 11 m north of the light.
    const path = [xy(-80, 11), xy(-12, 11), xy(0, 11), xy(0, 80)];
    const side = way(1, [1, 2, 3], path.slice(0, 3), { highway: 'residential' });
    const market = way(2, [4, 3, 5], [p, path[2], path[3]], { oneway: 'no' });
    const blvd = way(3, [6, 4, 7], [xy(80, 0), p, xy(-80, 0)]);
    const signs = [node(2, path[1], { highway: 'stop' }), node(4, p)];
    expect(matchControls(route(path), signs, [side, market, blvd]).map((c) => c.kind)).toEqual(['stop-sign']);
  });

  it('keeps the slip lane yield when the straight approach has a separate directional light', () => {
    // US 13 at Roosevelt Ave. The turn peels off before the through signal.
    const path = [xy(70, 0), p, xy(-4, 7), xy(-7, 12), xy(-9, 17), xy(-10, 22), xy(-9, 28), xy(16, 59)];
    const lamp = xy(-10, 0);
    const main = way(1, [1, 2, 3, 4], [xy(-24, 0), lamp, p, path[0]], { oneway: 'no' });
    const slip = way(2, [3, 5, 6, 7, 8, 9], path.slice(1, 7), { highway: 'trunk_link' });
    const controls = [node(2, lamp, { 'traffic_signals:direction': 'backward' }), node(7, path[4], { highway: 'give_way' })];
    expect(matchControls(route(path), controls, [main, slip]).map((c) => c.kind)).toEqual(['yield']);
  });

  it('keeps a merging ramp’s yield or stop sign off the adjacent road even when the two line up', () => {
    // Cherry Lane at DE 9. The slip lane runs beside the road just before merging into it.
    const ramp = [xy(-100, 55), xy(-30, 23), xy(-10, 12), xy(0, 9), xy(10, 7), xy(28, 0)];
    const main = route([xy(-100, 0), xy(28, 0), xy(100, 0)]);
    const fromRamp = route([...ramp, xy(100, 0)]);
    const link = way(1, [1, 2, 3, 4, 5, 6], ramp, { highway: 'primary_link' });
    const reverse = way(2, [6, 5, 4, 3, 2, 1], [...ramp].reverse(), { highway: 'primary_link', oneway: '-1' });
    for (const road of [link, reverse]) {
      for (const highway of ['give_way', 'stop']) {
        const sign = node(4, ramp[3], { highway });
        expect(matchControls(main, [sign], [road])).toEqual([]);
        expect(matchControls(fromRamp, [sign], [road])).toHaveLength(1);
      }
    }
  });

  it('keeps a signal reached at the end of a curved turn lane', () => {
    const lane = [xy(7, -74), xy(6, -36), xy(6, -28), xy(3, -23), xy(-1, -17), xy(-5, -15), xy(-11, -14)];
    const connector = way(1, [1, 2, 3, 4, 5, 6, 7], lane, { highway: 'trunk_link' });
    const other = way(2, [8, 7, 9], [xy(-15, 35), lane[6], xy(-9, -77)], { name: 'Dupont Boulevard' });
    const r = route([...lane, xy(-9, -77)]);
    expect(matchControls(r, [node(7, lane[6])], [connector, other])).toEqual([expect.objectContaining({ kind: 'signal' })]);
  });

  it('does not merge two direct passes just because the route turns around within the wider signal search', () => {
    const shortLoop = route([xy(-100, 0), p, xy(18, 0), xy(23, 0), xy(18, 0), p, xy(-100, 0)]);
    const controls = matchControls(shortLoop, [node(2, p)], [outgoing]);
    expect(controls.map((c) => Math.round(c.distanceM))).toEqual([100, 146]);
    const tight = route([xy(-100, 0), p, xy(19, 0), p, xy(-100, 0)]);
    expect(matchControls(tight, [node(2, p)], [outgoing]).map((c) => Math.round(c.distanceM))).toEqual([100, 138]);
  });

  it('groups the far side with the vehicle light even when the first marker is a crosswalk before it', () => {
    const path = [xy(-100, 0), xy(-18, 0), p, xy(22, 0), xy(62, 0), xy(140, 0)];
    const road = way(3, [1, 2, 3, 4, 5, 6], path);
    const controls = [
      node(2, path[1], { highway: 'crossing', 'crossing:signals': 'yes' }),
      node(3, p), node(4, path[3]), node(5, path[4]),
    ];
    const matches = matchControls(route(path), controls, [road]);
    expect(matches.map((c) => Math.round(c.distanceM))).toEqual([100, 162]);
  });

  it('does not chain successively stronger controls into a single intersection', () => {
    const path = [xy(-100, 0), xy(-18, 0), xy(15, 0), xy(48, 0), xy(150, 0)];
    const road = way(3, [1, 2, 3, 4, 5], path);
    const controls = [
      node(2, path[1], { highway: 'crossing', 'crossing:signals': 'yes' }),
      node(3, path[2], { highway: 'stop' }), node(4, path[3]),
    ];
    expect(matchControls(route(path), controls, [road]).map((c) => c.kind)).toEqual(['stop-sign', 'signal']);
  });

  it('groups the two crosswalks on either side of the stop on Patriot Drive at Levels Road', () => {
    const path = [xy(-100, 0), xy(-4, 0), p, xy(32, 0), xy(100, 0)];
    const road = way(3, [1, 2, 3, 4, 5], path);
    const crossing = { highway: 'crossing', 'crossing:signals': 'yes' };
    const controls = [node(2, path[1], crossing), node(3, p, { highway: 'stop' }), node(4, path[3], crossing)];
    expect(matchControls(route(path), controls, [road])).toEqual([expect.objectContaining({ ...p, kind: 'stop-sign' })]);
  });

  it('recognizes unsplit carriageways, including a vertex just beyond the 30 m trim margin', () => {
    const a = xy(-10, -28);
    const b = xy(10, 15);
    const roads = [
      way(1, [1, 2, 3, 4], [xy(-10, -60), a, xy(-10, 3), xy(-10, 60)]),
      way(2, [5, 6, 7, 8], [xy(10, 60), b, xy(10, 0), xy(10, -60)]),
    ];
    const controls = [node(2, a), node(6, b)];
    const through = route([xy(-100, 0), xy(100, 0)]);
    const parsed = parseOverpassResponse({ elements: [...controls, ...roads] });
    expect(matchControls(through, parsed.nodes, parsed.ways)).toEqual([expect.objectContaining({ kind: 'signal' })]);
    const bridge = roads.map((w) => ({ ...w, tags: { ...w.tags, bridge: 'yes', layer: '1' } }));
    const over = parseOverpassResponse({ elements: [...controls, ...bridge] });
    expect(matchControls(through, over.nodes, over.ways)).toEqual([]);
  });

  it('does not infer from a crossing road that carries both lights over the route without a junction', () => {
    const a = xy(0, -18);
    const b = xy(0, 18);
    const bridge = way(3, [1, 2, 3, 4, 5], [xy(0, -80), a, p, b, xy(0, 80)], { oneway: 'no' });
    const controls = [node(2, a, { direction: 'forward' }), node(4, b, { direction: 'backward' })];
    const through = route([xy(-150, 0), xy(150, 0)]);
    expect(matchControls(through, controls, [bridge])).toEqual([]);
    const sameLevel = way(4, [6, 3, 7], [xy(-80, 0), p, xy(80, 0)], { name: 'Main St' });
    expect(matchControls(through, controls, [bridge, sameLevel])).toEqual([expect.objectContaining({ kind: 'signal' })]);
  });

  it('rejects signal pairs on either side of a short bridge even if the tile omits the span', () => {
    const through = route([xy(-150, 0), xy(150, 0)]);
    for (const offset of [0, 10]) {
      const a = xy(-offset, -20);
      const b = xy(offset, 20);
      const near = xy(-offset, -5);
      const far = xy(offset, 5);
      const tags = { oneway: offset ? 'yes' : 'no' };
      const roads = [
        way(1, [1, 2, 3], [xy(-offset, -80), a, near], tags),
        way(2, [6, 5, 4], [xy(offset, 80), b, far], tags),
      ];
      const controls = [node(2, a, { direction: 'forward' }), node(5, b, { direction: 'forward' })];
      expect(matchControls(through, controls, roads)).toEqual([]);
      const beneathEdge = route([xy(-150, -4), xy(150, -4)]);
      expect(matchControls(beneathEdge, controls, roads)).toEqual([]);
      // The exact continuation is tagged even when the approach is not.
      const span = way(3, [3, 4], [near, far], { bridge: 'yes', layer: '1' });
      expect(matchControls(through, controls, [...roads, span])).toEqual([]);
      expect(matchControls(beneathEdge, controls, [...roads, span])).toEqual([]);
    }
  });

  it('recognizes a wide junction when the route line falls just beyond one stop line', () => {
    // US 13 at Old North Rd. On a slightly offset route the nearer stop line projects
    // closer to the route than the end of its approach, which still crosses the route.
    const a = xy(-10, -21);
    const b = xy(10, 8);
    const roads = [
      way(1, [1, 2, 3, 4], [xy(-10, -55), a, xy(-10, 0), xy(-10, 55)]),
      way(2, [5, 6, 7], [xy(10, 55), b, xy(10, 0)]),
    ];
    for (const y of [-5, 0, 5]) {
      const through = route([xy(-100, y), xy(100, y)]);
      expect(matchControls(through, [node(2, a), node(6, b)], roads)).toEqual([expect.objectContaining({ kind: 'signal' })]);
    }
  });
});

describe('signalized crosswalks at a vehicle junction', () => {
  // Marrows Rd has the signal between two carriageways of Whitechapel Dr / Kimberton Dr.
  const r = route([xy(-150, 0), xy(150, 0)]);
  const approach = way(1, [1, 2, 3], [xy(-60, 0), xy(-11, 0), xy(0, 0)], { name: 'Whitechapel Drive', highway: 'residential' });
  const crossing = way(2, [4, 3, 5, 6], [xy(0, -60), xy(0, 0), xy(0, 4), xy(0, 60)], {
    name: 'Marrows Road', highway: 'tertiary', oneway: 'no',
  });
  const walk = node(2, xy(-11, 0), { highway: 'crossing', 'crossing:signals': 'yes' });
  const light = node(5, xy(0, 4));

  it('recognizes the vehicle light when the crosswalk leads directly to the same junction', () => {
    const controls = matchControls(r, [walk, light], [approach, crossing]);
    expect(controls).toEqual([expect.objectContaining({ kind: 'signal', crossStreet: 'Marrows Rd' })]);
    expect(controlOsmFeatures.get(controls[0])).toMatchObject({ routeHighway: 'residential', crossHighway: 'tertiary' });
    const turn = route([xy(-150, 0), xy(0, 0), xy(0, -80)]);
    expect(matchControls(turn, [walk, light], [approach, crossing])).toEqual([expect.objectContaining({ kind: 'signal' })]);
  });

  it('skips both adjacent crossing lights on the separate Wyoming Rd slip lane onto Library Ave', () => {
    // Shortened OSM geometry. The slip lane has its own unsignalized crossing at (9, 17).
    const corner = xy(0, 0);
    const inbound = way(1, [1, 2, 3], [corner, xy(10, 4), xy(27, 9)], { name: 'Wyoming Road', oneway: 'no' });
    const outbound = way(2, [1, 4, 5], [corner, xy(-1, 11), xy(-3, 36)]);
    const lights = [
      node(1, corner), node(2, xy(10, 4), walk.tags), node(4, xy(-1, 11), walk.tags),
    ];
    const start = xy(100, 30);
    const end = xy(-8, 80);
    const slip = route([start, xy(42, 10), xy(17, 14), xy(15, 14), xy(11, 15), xy(8, 18), xy(4, 22), xy(2, 24), xy(-4, 39), end]);
    expect(matchControls(slip, lights, [inbound, outbound])).toEqual([]);
    const direct = route([start, xy(27, 9), xy(10, 4), corner, end]);
    expect(matchControls(direct, lights, [inbound, outbound])).toEqual([expect.objectContaining({ kind: 'signal' })]);
  });

  it('keeps a real crosswalk when the driver turns off or onto the road before the next light', () => {
    const side = way(1, [9, 3, 10], [xy(0, 60), xy(0, 0), xy(0, -60)], { name: 'Oak Avenue' });
    const road = way(2, [1, 2, 3, 4, 5], [xy(-60, 0), xy(-11, 0), xy(0, 0), xy(13, 0), xy(60, 0)], { oneway: 'no' });
    const farSide = way(3, [11, 4, 12], [xy(13, -60), xy(13, 0), xy(13, 60)], { name: 'Oak Avenue' });
    const entry = way(4, [1, 4, 3, 2, 5], [xy(60, 0), xy(13, 0), xy(0, 0), xy(-11, 0), xy(-60, 0)]);
    const lights = [walk, node(4, xy(13, 0))];
    for (const offset of [5, 8]) {
      const turnOff = route([xy(-100, -offset), xy(0, -offset), xy(0, -100)]);
      const turnOn = route([xy(0, 100), xy(0, offset), xy(-100, offset)]);
      expect(matchControls(turnOff, lights, [road, side, farSide])).toEqual([expect.objectContaining({ kind: 'pedestrian-signal' })]);
      expect(matchControls(turnOn, lights, [entry, side, farSide])).toEqual([expect.objectContaining({ kind: 'pedestrian-signal' })]);
    }
  });

  it('preserves the signal on a wide inside turn with a crosswalk and a corner just outside 12 m', () => {
    const turn = route([xy(-100, -9), xy(-9, -9), xy(-9, -100)]);
    const main = way(1, [1, 2, 3, 4], [xy(-60, 0), xy(-11, 0), xy(0, 0), xy(60, 0)], { oneway: 'no' });
    const side = way(2, [5, 3, 6], [xy(0, 60), xy(0, 0), xy(0, -60)], { name: 'Oak Avenue' });
    expect(matchControls(turn, [walk, node(3, xy(0, 0))], [main, side])).toEqual([
      expect.objectContaining({ kind: 'signal', crossStreet: 'Oak Ave' }),
    ]);
  });

  it('follows a shared median road to the signal on the other carriageway only with a signalized crossing', () => {
    // DE 7 at Rivers End Dr. One signal is at the opposite carriageway, across a 17 m median.
    const across = xy(0, 17);
    const median = way(2, [3, 5], [xy(0, 0), across], { name: 'Rivers End Drive', oneway: 'no' });
    const opposite = way(3, [7, 5, 8], [xy(60, 17), across, xy(-60, 17)], { name: 'Whitechapel Drive' });
    const lamp = node(5, across);
    const roads = [approach, opposite, median];
    expect(matchControls(r, [lamp], roads)).toEqual([]);
    for (const y of [0, 6]) {
      const through = route([xy(-150, y), xy(150, y)]);
      expect(matchControls(through, [walk, lamp], roads)).toEqual([expect.objectContaining({ kind: 'signal', crossStreet: 'Rivers End Dr' })]);
    }
    expect(matchControls(r, [walk, lamp], [approach, opposite])).toEqual([expect.objectContaining({ kind: 'pedestrian-signal' })]);
    const adjacent = { ...opposite, tags: { ...opposite.tags, name: 'Unrelated Street' } };
    expect(matchControls(r, [walk, lamp], [approach, adjacent, median])).toEqual([expect.objectContaining({ kind: 'pedestrian-signal' })]);
    const turn = route([xy(-100, 0), xy(0, 0), xy(0, -100)]);
    for (const oneway of ['no', 'yes', '-1']) {
      const continuous = way(4, [9, 3, 11, 5, 10], [xy(0, -60), xy(0, 0), xy(0, 8), across, xy(0, 60)], { name: 'Rivers End Drive', oneway });
      for (const path of [r, turn]) {
        expect(matchControls(path, [walk, lamp], [approach, opposite, continuous])).toEqual([
          expect.objectContaining({ kind: 'signal', crossStreet: 'Rivers End Dr' }),
        ]);
      }
    }
  });

  it('keeps a pedestrian light for a disconnected crossing, a driveway, or a crosswalk alone', () => {
    const ped = matchControls(r, [walk], [approach, crossing]);
    expect(ped.map((c) => c.kind)).toEqual(['pedestrian-signal']);
    expect(matchControls(r, [walk, light], [approach, { ...crossing, nodes: [4, 9, 5, 6] }])).toEqual(ped);
    expect(matchControls(r, [walk, light], [approach, { ...crossing, tags: { highway: 'service' } }])).toEqual(ped);
  });

  it('does not promote a crosswalk using a signal explicitly facing away from the junction', () => {
    const outward = node(5, xy(0, 4), { 'traffic_signals:direction': 'forward' });
    expect(matchControls(r, [walk, outward], [approach, crossing])).toEqual(matchControls(r, [walk], [approach, crossing]));
  });
});
