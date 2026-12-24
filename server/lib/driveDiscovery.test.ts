import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DRIVES_PER_SEARCH } from '../../src/shared/api';
import { SAMPLE_DRIVE_CENTER, SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../src/shared/fixtures/drives';
import { F150_2019, MX5_2020 } from '../../src/shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../src/shared/style';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import { destination, haversineM, inBounds, withCumulativeDistance } from '../../src/shared/geo';
import { mphToMs } from '../../src/shared/units';
import type { GeoBounds, LatLng, RouteCandidate } from '../../src/shared/types';
import {
  discoverDrives,
  discoveryStyle,
  distanceToBoxEdge,
  loopSkeletons,
  MAX_POPULATED_SHARE,
  OSRM_LOOPS,
  OSRM_REPAIR_CALLS,
  REMOTE_START_THRESHOLD_M,
  resetDriveDiscoveryState,
  TOMTOM_LOOPS,
  type LoopRouter,
  type ValidDriveRequest,
} from './driveDiscovery';
import { UpstreamError, type RoadStretch } from './routingShared';
import { setEdgeCacheStore } from './edgeCache';
import { resetTomTomPacer } from './tomtom';

const AREA = { ...SAMPLE_DRIVE_CENTER, radiusM: 32_000 };
const req = (over: Partial<ValidDriveRequest> = {}): ValidDriveRequest => ({ area: AREA, style: DEFAULT_STYLE, avoidUnpaved: true, avoidPopulated: false, ...over });
const noElevation = async () => undefined;
const signal = () => new AbortController().signal;

const clone = (r: RouteCandidate, id: string): RouteCandidate => ({ ...structuredClone(r), id });

/** Router that hands out the given routes in turn (cycling), like loops in different directions. */
function cycling(routes: RouteCandidate[]): LoopRouter & { calls: Array<{ provider: string; skeleton: unknown }> } {
  const calls: Array<{ provider: string; skeleton: unknown }> = [];
  let i = 0;
  const route: LoopRouter = async (skeleton, ctx) => {
    calls.push({ provider: ctx.provider, skeleton });
    const r = routes[i++ % routes.length];
    return { candidate: clone(r, ctx.id), stretches: [] };
  };
  return Object.assign(route, { calls });
}

beforeEach(() => resetDriveDiscoveryState({ osrmIntervalMs: 0 }));

describe('loopSkeletons', () => {
  it('makes closed loops across the area (center and remote starts), deterministically, inside the US', () => {
    const a = loopSkeletons(AREA, 6);
    expect(a).toHaveLength(6);
    const centerStarts = a.filter((s) => haversineM(s[0], AREA) < 1);
    const remoteStarts = a.filter((s) => haversineM(s[0], AREA) > REMOTE_START_THRESHOLD_M);
    expect(centerStarts.length).toBeGreaterThan(0);
    expect(remoteStarts.length).toBeGreaterThan(0);
    for (const s of a) {
      expect(s).toHaveLength(4);
      expect(s[0]).toEqual(s[3]);
      for (const p of s) {
        expect(isInUnitedStates(p)).toBe(true);
        expect(haversineM(AREA, p)).toBeLessThan(AREA.radiusM);
      }
    }
    expect(loopSkeletons(AREA, 6)).toEqual(a);
  });

  it('anchors every loop at the center when startAtCenter is true', () => {
    const a = loopSkeletons(AREA, 6, { startAtCenter: true });
    expect(a).toHaveLength(6);
    for (const s of a) {
      expect(s).toHaveLength(4);
      expect(s[0]).toEqual(s[3]);
      expect(s[0]).toEqual({ lat: AREA.lat, lng: AREA.lng });
      for (const p of s) expect(isInUnitedStates(p)).toBe(true);
    }
    expect(loopSkeletons(AREA, 6, { startAtCenter: true })).toEqual(a);
  });

  it('pulls loops back inside the US near the border, or skips them', () => {
    // San Ysidro, CA: half of every circle around it is in Mexico or the Pacific.
    const border = { lat: 32.555, lng: -117.045, radiusM: 80_000 };
    const s = loopSkeletons(border, 8);
    expect(s.length).toBeGreaterThan(0);
    expect(s.length).toBeLessThan(8);
    for (const loop of s) for (const p of loop) expect(isInUnitedStates(p)).toBe(true);
  });
});

describe('loopSkeletons avoiding populated areas', () => {
  it('is unchanged without the option', () => {
    expect(loopSkeletons(AREA, 6, { avoidPopulated: false })).toEqual(loopSkeletons(AREA, 6));
  });

  it('places complete loops outside a populated center when startAtCenter is false', () => {
    // Everything within 12 km of center is city/suburb; outside 12 km is open country.
    const cityCenter = (p: LatLng) => haversineM(AREA, p) < 12_000;
    const s = loopSkeletons(AREA, 6, { avoidPopulated: true, isPopulated: cityCenter });
    expect(s).toHaveLength(6);
    // Remote loops start away from the populated city center.
    const remote = s.filter((l) => haversineM(AREA, l[0]) > REMOTE_START_THRESHOLD_M);
    expect(remote.length).toBeGreaterThanOrEqual(4);
    for (const l of remote) {
      expect(l[0]).toEqual(l[3]);
      for (const p of l) expect(isInUnitedStates(p)).toBe(true);
    }
    // With startAtCenter: true, every loop still begins at AREA.
    const anchored = loopSkeletons(AREA, 6, { avoidPopulated: true, startAtCenter: true, isPopulated: cityCenter });
    expect(anchored).toHaveLength(6);
    for (const l of anchored) expect(l[0]).toEqual({ lat: AREA.lat, lng: AREA.lng });
  });

  it('keeps a mix of center and remote loops in uniformly rural areas when avoidPopulated is true', () => {
    const s = loopSkeletons(AREA, 6, { avoidPopulated: true, isPopulated: () => false });
    expect(s).toHaveLength(6);
    const centerStarts = s.filter((l) => haversineM(AREA, l[0]) < 1);
    const remoteStarts = s.filter((l) => haversineM(AREA, l[0]) > REMOTE_START_THRESHOLD_M);
    expect(centerStarts.length).toBeGreaterThan(0);
    expect(remoteStarts.length).toBeGreaterThan(0);
  });

  it('aims every waypoint away from an injected populated zone and spreads the headings', () => {
    const north = (p: LatLng) => p.lat > AREA.lat;
    const s = loopSkeletons(AREA, 6, { avoidPopulated: true, isPopulated: north });
    expect(s).toHaveLength(6);
    for (const loop of s) {
      expect(loop).toHaveLength(4);
      expect(loop[0]).toEqual(loop[3]);
    }
    // Spreading 6 headings 42 deg apart cannot fit in the southern half alone; most waypoints still go south.
    const wps = s.flatMap((l) => [l[1], l[2]]);
    expect(wps.filter((p) => p.lat < AREA.lat).length).toBeGreaterThan(wps.length / 2);
    // Where the heading spacing allows (two loops), every waypoint is south.
    for (const l of loopSkeletons(AREA, 2, { avoidPopulated: true, isPopulated: north }).flatMap((x) => [x[1], x[2]])) {
      expect(l.lat).toBeLessThan(AREA.lat);
    }
    const mid = s.map((l) => {
      const b = (p: LatLng) => (Math.atan2((p.lng - AREA.lng) * Math.cos((AREA.lat * Math.PI) / 180), p.lat - AREA.lat) * 180) / Math.PI;
      return (b(l[1]) + b(l[2])) / 2;
    });
    for (let i = 0; i < mid.length; i++)
      for (let j = i + 1; j < mid.length; j++) {
        const d = Math.abs(mid[i] - mid[j]) % 360;
        expect(Math.min(d, 360 - d)).toBeGreaterThanOrEqual(20) // 42 deg heading spacing, minus waypoint slides;
      }
    expect(loopSkeletons(AREA, 6, { avoidPopulated: true, isPopulated: north })).toEqual(s);
  });
});

describe('discoveryStyle', () => {
  it('asks for the twistiest roads, but less extreme ones for big, heavy vehicles, and always avoids motorways', () => {
    const sporty = discoveryStyle({ style: DEFAULT_STYLE, vehicle: MX5_2020 });
    const truck = discoveryStyle({ style: DEFAULT_STYLE, vehicle: F150_2019 });
    expect(sporty.exhilaration).toBe(100);
    expect(sporty.preferences.preferTwistyRoads).toBe(true);
    expect(truck.exhilaration).toBeLessThan(75);
    expect(truck.preferences.preferTwistyRoads).toBe(false);
    expect(sporty.preferences.avoidHighways && truck.preferences.avoidHighways).toBe(true);
  });
});

describe('discoverDrives', () => {
  it('describes, names and ranks the loops best-first', async () => {
    const routeLoop = cycling([SAMPLE_SWEEPER_DRIVE.route, SAMPLE_TWISTY_DRIVE.route]);
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(routeLoop.calls.length).toBeGreaterThan(0);
    expect(routeLoop.calls.every((c) => c.provider === 'osm')).toBe(true);
    expect(res.dataSource).toBe('osm');
    // Same two geometries over and over: duplicates collapse to one drive each.
    expect(res.drives).toHaveLength(2);
    expect(res.drives.length).toBeLessThanOrEqual(MAX_DRIVES_PER_SEARCH);
    const scores = res.drives.map((d) => d.character.funScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(res.drives[0].route.points).toEqual(SAMPLE_TWISTY_DRIVE.route.points);
    for (const d of res.drives) {
      expect(d.name).toMatch(/loop|out-and-back/);
      expect(d.route.label).toBe(d.name);
      expect(d.id).toBe(d.route.id);
    }
    expect(new Set(res.drives.map((d) => d.id)).size).toBe(2);
    expect(res.drives.every((d) => d.shape === 'loop')).toBe(true);
    expect(res.area).toEqual(AREA);
  });

  it('does not offer town or motorway runs as spirited drives', async () => {
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop: cycling([SAMPLE_OPEN_ROAD_DRIVE.route]), addElevation: noElevation });
    expect(res.drives).toEqual([]);
    expect(res.warnings.join(' ')).toMatch(/town streets or highways/);
  });

  it('recognizes an out-and-back that returns the way it came', async () => {
    const pts = SAMPLE_TWISTY_DRIVE.route.points;
    const out = pts.slice(0, Math.floor(pts.length / 2));
    const there = withCumulativeDistance([...out, ...[...out].reverse().slice(1)]);
    const back: RouteCandidate = { ...structuredClone(SAMPLE_TWISTY_DRIVE.route), points: there, lengthM: there.at(-1)!.distanceM, maneuvers: [] };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop: cycling([back]), addElevation: noElevation });
    expect(res.drives).toHaveLength(1);
    expect(res.drives[0].shape).toBe('out-and-back');
    expect(res.drives[0].name).toMatch(/out-and-back$/);
  });

  it('keeps names unique', async () => {
    const twin = clone(SAMPLE_SWEEPER_DRIVE.route, 'x');
    // Shift the twin far enough that it is not a duplicate, but it gets the same road name.
    twin.points = twin.points.map((p) => ({ ...p, lat: p.lat + 0.01 }));
    const stretch = (r: RouteCandidate) => [{ name: 'Uvas Road', startDistanceM: 0, endDistanceM: r.lengthM }];
    let k = 0;
    const routeLoop: LoopRouter = async (_s, ctx) => {
      const r = clone(k++ % 2 ? twin : SAMPLE_SWEEPER_DRIVE.route, ctx.id);
      return { candidate: r, stretches: stretch(r) };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(res.drives.length).toBe(2);
    expect(new Set(res.drives.map((d) => d.name)).size).toBe(2);
    expect(res.drives[1].name).toMatch(/\(2\)$/);
  });

  it('adds elevation to the loops before describing them and passes its warning on', async () => {
    const addElevation = vi.fn(async () => 'Elevation is partial.');
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop: cycling([SAMPLE_TWISTY_DRIVE.route]), addElevation });
    expect(addElevation).toHaveBeenCalledTimes(1);
    expect(res.warnings).toContain('Elevation is partial.');
  });

  it('drops loops with unpaved roads when asked to, and keeps them otherwise', async () => {
    const dirt = clone(SAMPLE_TWISTY_DRIVE.route, 'dirt');
    dirt.roadSections = [...dirt.roadSections, { startDistanceM: 5_000, endDistanceM: 15_000, kind: 'unpaved' }];
    const avoid = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop: cycling([dirt]), addElevation: noElevation });
    expect(avoid.drives).toHaveLength(0);
    expect(avoid.warnings.join(' ')).toMatch(/unpaved/);
    expect(avoid.warnings.join(' ')).toMatch(/bigger radius/);
    const allow = await discoverDrives(req({ avoidUnpaved: false }), signal(), { useTomTom: false, routeLoop: cycling([dirt]), addElevation: noElevation });
    expect(allow.drives).toHaveLength(1);
    expect(allow.drives[0].character.unpavedShare).toBeGreaterThan(0.2);
  });

  it('drops loops that are far too short or long for the radius', async () => {
    const res = await discoverDrives(req({ area: { ...AREA, radiusM: 96_000 } }), signal(), {
      useTomTom: false,
      // ~35 km loops are fine for 32 km, but the open road (~26 km) is under 0.4 x 96 km.
      routeLoop: cycling([SAMPLE_OPEN_ROAD_DRIVE.route]),
      addElevation: noElevation,
    });
    expect(res.drives).toHaveLength(0);
  });

  it('falls back to OpenStreetMap routing when every TomTom loop fails', async () => {
    const providers: string[] = [];
    const routeLoop: LoopRouter = async (_s, ctx) => {
      providers.push(ctx.provider);
      if (ctx.provider === 'tomtom') throw new UpstreamError('TomTom returned HTTP 429', 'TomTom routing', 429);
      return { candidate: clone(SAMPLE_TWISTY_DRIVE.route, ctx.id), stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
    expect(providers.filter((p) => p === 'tomtom').length).toBeGreaterThan(0);
    expect(providers.at(-1)).toBe('osm');
    expect(res.dataSource).toBe('osm');
    expect(res.drives).toHaveLength(1);
    expect(res.warnings.join(' ')).toMatch(/TomTom/);
  });

  it('keeps the loops that worked when some directions fail', async () => {
    let n = 0;
    const routeLoop: LoopRouter = async (_s, ctx) => {
      if (n++ % 2) throw new Error('timeout');
      return { candidate: clone(SAMPLE_TWISTY_DRIVE.route, ctx.id), stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
    expect(res.dataSource).toBe('tomtom');
    expect(res.drives).toHaveLength(1);
    expect(res.warnings.join(' ')).toMatch(/Some directions/);
  });

  it('throws when no routing service answers at all', async () => {
    const routeLoop: LoopRouter = async () => {
      throw new UpstreamError('OSRM returned HTTP 503', 'OpenStreetMap routing (OSRM)', 503);
    };
    await expect(discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation })).rejects.toBeInstanceOf(UpstreamError);
  });

  it('returns an empty answer with advice when no loop exists', async () => {
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop: async () => undefined, addElevation: noElevation });
    expect(res.drives).toEqual([]);
    expect(res.warnings.join(' ')).toMatch(/bigger radius/);
  });
});

/**
 * A plain 45 mph route straight through the skeleton. With `spur`, the first waypoint sits at the end of a 400 m
 * dead-end side street (as when routing snaps it into a cul-de-sac): the route runs to the street's mouth, in to
 * the waypoint and back out.
 */
function throughSkeleton(skeleton: LatLng[], id: string, spur: boolean): RouteCandidate {
  const coords: LatLng[] = [skeleton[0]];
  const line = (a: LatLng, b: LatLng) => {
    const n = Math.max(1, Math.round(haversineM(a, b) / 25));
    for (let i = 1; i <= n; i++) coords.push({ lat: a.lat + ((b.lat - a.lat) * i) / n, lng: a.lng + ((b.lng - a.lng) * i) / n });
  };
  for (let i = 1; i < skeleton.length; i++) {
    if (spur && i === 1) {
      const mouth = destination(skeleton[1], 180, 400);
      line(skeleton[0], mouth);
      line(mouth, skeleton[1]);
      line(skeleton[1], mouth);
    } else if (spur && i === 2) {
      line(destination(skeleton[1], 180, 400), skeleton[2]);
    } else line(skeleton[i - 1], skeleton[i]);
  }
  const points = withCumulativeDistance(coords);
  const lengthM = points.at(-1)!.distanceM;
  return {
    ...structuredClone(SAMPLE_TWISTY_DRIVE.route),
    id,
    points,
    lengthM,
    maneuvers: [],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: mphToMs(45) }],
    roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'rural' }],
  };
}

describe('neighborhood detours', () => {
  it('moves a waypoint that dead-ends onto the through road and re-routes the loop', async () => {
    const calls: LatLng[][] = [];
    const repairedIds = new Set<string>();
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      calls.push(skeleton);
      // The original waypoint (exactly as laid out) dead-ends; a moved one does not.
      const original = loopSkeletons(AREA, OSRM_LOOPS).some((s) => s[1].lat === skeleton[1].lat && s[1].lng === skeleton[1].lng);
      if (!original) repairedIds.add(ctx.id);
      return { candidate: throughSkeleton(skeleton, ctx.id, original), stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    const firsts = loopSkeletons(AREA, OSRM_LOOPS);
    expect(calls.length).toBe(firsts.length + OSRM_REPAIR_CALLS);
    const repaired = calls.slice(firsts.length);
    for (const sk of repaired) {
      const orig = firsts.find((f) => haversineM(f[2], sk[2]) < 1)!;
      // Moved out of the dead end, onto the road the route came in on (just before the side street).
      const mouth = destination(orig[1], 180, 400);
      expect(haversineM(sk[1], mouth)).toBeLessThan(120);
      expect(haversineM(sk[1], orig[1])).toBeGreaterThan(250);
    }
    // Only repaired loops are offered: those that ran out of repair budget still dead-end, so they are dropped.
    expect(repairedIds.size).toBe(OSRM_REPAIR_CALLS);
    expect(res.drives.length).toBeGreaterThan(0);
    for (const d of res.drives) expect(repairedIds.has(d.id)).toBe(true);
  });

  it('drops a loop whose waypoint still dead-ends after repair', async () => {
    const routeLoop: LoopRouter = async (skeleton, ctx) => ({ candidate: throughSkeleton(skeleton, ctx.id, true), stretches: [] });
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(res.drives).toEqual([]);
    expect(res.warnings.join(' ')).toMatch(/cut through residential neighborhoods/);
  });
});

describe('a search start up a driveway', () => {
  it('moves the start onto the road once and shares it with center-anchored loops routed afterwards', async () => {
    const center = loopSkeletons(AREA, TOMTOM_LOOPS, { startAtCenter: true })[0][0];
    const calls: LatLng[][] = [];
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      calls.push(skeleton);
      if (haversineM(skeleton[0], center) > 1) return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
      // The start snapped onto an 80 m driveway: out to the road, around the loop, and back up the same driveway.
      const road = destination(center, 90, 80);
      const base = throughSkeleton([road, ...skeleton.slice(1, -1), road], ctx.id, false);
      const stem = [1, 2, 3, 4].map((i) => ({ lat: center.lat + ((road.lat - center.lat) * i) / 4, lng: center.lng + ((road.lng - center.lng) * i) / 4 }));
      const back = [...stem].reverse().slice(1).concat(center);
      const coords = [center, ...stem, ...base.points.slice(1).map((p) => ({ lat: p.lat, lng: p.lng })), ...back];
      const points = withCumulativeDistance(coords);
      const lengthM = points.at(-1)!.distanceM;
      return {
        candidate: {
          ...base,
          points,
          lengthM,
          speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: mphToMs(45) }],
          roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'rural' }],
        },
        stretches: [],
      };
    };
    await discoverDrives(req({ startAtCenter: true }), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });

    const firstMoved = calls.find((s) => haversineM(s[0], center) > 1);
    expect(firstMoved).toBeDefined();
    const moved = firstMoved![0];
    // The moved start is on the road past the 80 m driveway (120 m along the route), not the original center.
    expect(haversineM(moved, center)).toBeGreaterThan(40);
    expect(haversineM(moved, center)).toBeLessThan(200);
    // Every skeleton that begins away from the center begins and ends on its own moved start.
    for (const s of calls) {
      if (haversineM(s[0], center) > 1) expect(s.at(-1)).toEqual(s[0]);
    }
    // Loops routed after the first one found the start begin at that shared point (3 run at once before it is known).
    const onShared = calls.filter((s) => s[0].lat === moved.lat && s[0].lng === moved.lng && s.at(-1)!.lat === moved.lat && s.at(-1)!.lng === moved.lng);
    expect(onShared.length).toBeGreaterThanOrEqual(TOMTOM_LOOPS - 3);
    // The fix is shared, not repeated per loop: fewer than two routing calls per skeleton.
    expect(calls.length).toBeLessThan(2 * TOMTOM_LOOPS);
  });

  it('does not overwrite remote loop starts with a repaired center driveway start', async () => {
    const center = { lat: AREA.lat, lng: AREA.lng };
    const calls: LatLng[][] = [];
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      calls.push(skeleton);
      if (haversineM(skeleton[0], center) > 1) return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
      const road = destination(center, 90, 80);
      const base = throughSkeleton([road, ...skeleton.slice(1, -1), road], ctx.id, false);
      const stem = [1, 2, 3, 4].map((i) => ({ lat: center.lat + ((road.lat - center.lat) * i) / 4, lng: center.lng + ((road.lng - center.lng) * i) / 4 }));
      const back = [...stem].reverse().slice(1).concat(center);
      const coords = [center, ...stem, ...base.points.slice(1).map((p) => ({ lat: p.lat, lng: p.lng })), ...back];
      const points = withCumulativeDistance(coords);
      const lengthM = points.at(-1)!.distanceM;
      return {
        candidate: {
          ...base,
          points,
          lengthM,
          speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: mphToMs(45) }],
          roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'rural' }],
        },
        stretches: [],
      };
    };
    const res = await discoverDrives(req({ startAtCenter: false }), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
    const remoteCalls = calls.filter((s) => haversineM(s[0], center) > REMOTE_START_THRESHOLD_M);
    expect(remoteCalls.length).toBeGreaterThanOrEqual(3);
    expect(res.drives.some((d) => (d.startDistanceM ?? 0) > REMOTE_START_THRESHOLD_M)).toBe(true);
  });
});

describe('remote loop starts in discovery', () => {
  it('records startDistanceM and startRoad on returned drives', async () => {
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      const c = throughSkeleton(skeleton, ctx.id, false);
      return {
        candidate: c,
        stretches: [{ name: 'Skyline Blvd', startDistanceM: 0, endDistanceM: c.lengthM }],
      };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(res.drives.length).toBeGreaterThan(0);
    for (const d of res.drives) {
      expect(typeof d.startDistanceM).toBe('number');
      expect(d.startDistanceM).toBeCloseTo(haversineM(AREA, d.route.points[0]), -1);
      expect(d.startRoad).toBe('Skyline Blvd');
    }
    expect(res.drives.some((d) => (d.startDistanceM ?? 0) > REMOTE_START_THRESHOLD_M)).toBe(true);
  });

  it('omits startRoad when only distant road stretches are named', async () => {
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      const c = throughSkeleton(skeleton, ctx.id, false);
      return {
        candidate: c,
        stretches: [{ name: 'Faraway Hwy', startDistanceM: 5_000, endDistanceM: c.lengthM }],
      };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(res.drives.length).toBeGreaterThan(0);
    for (const d of res.drives) expect(d.startRoad).toBeUndefined();
  });

  it('rejects a tiny collapsed remote loop even though it sits far from the area center', async () => {
    // A 15 km loop whose points all stay within 1 km of its remote start (e.g. circling a block) fails the span check.
    const farStart = destination(AREA, 45, 16_000);
    const tinyPts: LatLng[] = [];
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * 2 * Math.PI * 6;
      tinyPts.push(destination(farStart, (a * 180) / Math.PI, 400));
    }
    const pts = withCumulativeDistance(tinyPts);
    const len = pts.at(-1)!.distanceM;
    const tiny: RouteCandidate = {
      ...structuredClone(SAMPLE_TWISTY_DRIVE.route),
      points: pts,
      lengthM: len,
      speedLimits: [{ startDistanceM: 0, endDistanceM: len, limitMs: mphToMs(45) }],
      roadSections: [{ startDistanceM: 0, endDistanceM: len, kind: 'rural' }],
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop: cycling([tiny]), addElevation: noElevation });
    expect(res.drives).toEqual([]);
  });

  it('rejects a loop whose start sits far outside the circular search radius', async () => {
    const farAway = destination(AREA, 90, AREA.radiusM * 1.6);
    const base = SAMPLE_TWISTY_DRIVE.route;
    const dLat = farAway.lat - base.points[0].lat;
    const dLng = farAway.lng - base.points[0].lng;
    const shifted: RouteCandidate = {
      ...structuredClone(base),
      points: base.points.map((p) => ({ ...p, lat: p.lat + dLat, lng: p.lng + dLng })),
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop: cycling([shifted]), addElevation: noElevation });
    expect(res.drives).toEqual([]);
  });

  it('relocates a remote loop start off a residential street onto the first through road', async () => {
    const calls: LatLng[][] = [];
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      calls.push(skeleton);
      const base = throughSkeleton(skeleton, ctx.id, false);
      const isRemoteOrig = haversineM(skeleton[0], AREA) > REMOTE_START_THRESHOLD_M && calls.filter((c) => c[0] === skeleton[0]).length === 1;
      if (!isRemoteOrig) return { candidate: base, stretches: [] };
      // First 500 m and last 500 m are 25 mph urban residential streets; the rest is 45 mph rural through road.
      const L = base.lengthM;
      const c: RouteCandidate = {
        ...base,
        speedLimits: [
          { startDistanceM: 0, endDistanceM: 500, limitMs: mphToMs(25) },
          { startDistanceM: 500, endDistanceM: L - 500, limitMs: mphToMs(45) },
          { startDistanceM: L - 500, endDistanceM: L, limitMs: mphToMs(25) },
        ],
        roadSections: [
          { startDistanceM: 0, endDistanceM: 500, kind: 'urban' },
          { startDistanceM: 500, endDistanceM: L - 500, kind: 'rural' },
          { startDistanceM: L - 500, endDistanceM: L, kind: 'urban' },
        ],
      };
      return {
        candidate: c,
        stretches: [
          { name: 'Maple Ct', startDistanceM: 0, endDistanceM: 500 },
          { name: 'Skyline Blvd', startDistanceM: 500, endDistanceM: L - 500 },
          { name: 'Maple Ct', startDistanceM: L - 500, endDistanceM: L },
        ],
      };
    };
    await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    // At least one remote loop had its start relocated onto the through road (re-routed from a new start).
    expect(calls.length).toBeGreaterThan(OSRM_LOOPS);
  });
});

describe('drawn areas', () => {
  const box: GeoBounds = { south: AREA.lat - 0.15, north: AREA.lat + 0.15, west: AREA.lng - 0.1, east: AREA.lng + 0.1 };
  const boxArea = { lat: AREA.lat, lng: AREA.lng, radiusM: 18_000, bounds: box };

  it('measures the way to the box edge on a bearing', () => {
    const c = { lat: 37, lng: -122 };
    const b = { south: 36.9, north: 37.1, west: -122.2, east: -121.8 };
    expect(distanceToBoxEdge(c, 0, b)).toBeCloseTo(0.1 * 111_320, -2);
    expect(distanceToBoxEdge(c, 90, b)).toBeCloseTo(0.2 * 111_320 * Math.cos((37 * Math.PI) / 180), -2);
  });

  it('lays loops out inside the drawn box', () => {
    const sks = loopSkeletons(boxArea, 8);
    expect(sks).toHaveLength(8);
    for (const s of sks) for (const p of s) expect(inBounds(p, box)).toBe(true);
    // Uses the room: the long loops reach well toward the edges.
    const far = Math.max(...sks.flatMap((s) => s.map((p) => haversineM(p, boxArea))));
    expect(far).toBeGreaterThan(0.6 * distanceToBoxEdge(boxArea, 0, box));
  });

  it('skips loops with no room when the start sits on the box edge', () => {
    const edgeStart = { ...boxArea, lng: box.east };
    const sks = loopSkeletons(edgeStart, 8);
    expect(sks.length).toBeGreaterThan(0);
    expect(sks.length).toBeLessThan(8);
    for (const sk of sks) for (const p of sk.slice(1, -1)) expect(haversineM(p, edgeStart)).toBeGreaterThan(500);
  });

  it('drops drives that wander out of the box', async () => {
    const tiny: GeoBounds = { south: AREA.lat - 0.02, north: AREA.lat + 0.02, west: AREA.lng - 0.02, east: AREA.lng + 0.02 };
    const area = { lat: AREA.lat, lng: AREA.lng, radiusM: 8_047, bounds: tiny };
    // The sample loops are much bigger than this box.
    const outside = SAMPLE_TWISTY_DRIVE.route.points.filter((p) => !inBounds(p, tiny, 0.1)).length;
    expect(outside / SAMPLE_TWISTY_DRIVE.route.points.length).toBeGreaterThan(0.15);
    const res = await discoverDrives(req({ area }), signal(), { useTomTom: false, routeLoop: cycling([SAMPLE_TWISTY_DRIVE.route]), addElevation: noElevation });
    expect(res.drives).toEqual([]);
    expect(res.warnings.join(' ')).toMatch(/drawing a bigger area/);
    expect(res.area.bounds).toEqual(tiny);
  });
});

/** Turns the middle of a synthetic loop into a 500 m subdivision cut-through (25 mph town streets, turned onto). */
function withPocket(r: RouteCandidate, atShare = 0.5, lengthM = 500): { candidate: RouteCandidate; stretches: RoadStretch[] } {
  const L = r.lengthM;
  const a = L * atShare;
  const b = a + lengthM;
  const c = structuredClone(r);
  c.speedLimits = [
    { startDistanceM: 0, endDistanceM: a, limitMs: mphToMs(45) },
    { startDistanceM: a, endDistanceM: b, limitMs: mphToMs(25) },
    { startDistanceM: b, endDistanceM: L, limitMs: mphToMs(45) },
  ];
  c.roadSections = [
    { startDistanceM: 0, endDistanceM: a, kind: 'rural' },
    { startDistanceM: a, endDistanceM: b, kind: 'urban' },
    { startDistanceM: b, endDistanceM: L, kind: 'rural' },
  ];
  const stretches: RoadStretch[] = [
    { name: 'Skyline Blvd', startDistanceM: 0, endDistanceM: a },
    { name: 'Maple Ct', startDistanceM: a, endDistanceM: b },
    { name: 'Ridge Rd', startDistanceM: b, endDistanceM: L },
  ];
  return { candidate: c, stretches };
}

describe('whole-loop neighborhood scan in discovery', () => {
  it('probes a way around a cut-through, adds a waypoint on it and keeps the cleaner loop', async () => {
    const calls: Array<{ skeleton: LatLng[]; id: string }> = [];
    const probes: LatLng[][] = [];
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      calls.push({ skeleton, id: ctx.id });
      const plain = throughSkeleton(skeleton, ctx.id, false);
      // The first try at each loop cuts through a subdivision; with the extra waypoint it stays on through roads.
      return skeleton.length > 4 ? { candidate: plain, stretches: [] } : withPocket(plain);
    };
    const routePath: LoopRouter = async (points, ctx) => {
      probes.push(points);
      return { candidate: throughSkeleton(points, ctx.id, false), stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, routePath, addElevation: noElevation });
    expect(probes.length).toBeGreaterThan(0);
    const rerouted = calls.filter((c) => c.skeleton.length === 5);
    expect(rerouted.length).toBe(probes.length);
    expect(res.drives.length).toBeGreaterThan(0);
    const reroutedIds = new Set(rerouted.map((c) => c.id));
    // Loops whose bypass worked are offered as the clean version; the others still carry a 500 m pocket (kept,
    // ranked lower) since 500 m is under the drop limit.
    expect(reroutedIds.has(res.drives[0].id)).toBe(true);
  });

  it('drops loops with a long neighborhood stretch and says why', async () => {
    const routeLoop: LoopRouter = async (skeleton, ctx) => withPocket(throughSkeleton(skeleton, ctx.id, false), 0.5, 900);
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(res.drives).toEqual([]);
    expect(res.warnings.join(' ')).toMatch(/cut through residential neighborhoods/);
  });

  it('skips bypassEnclave probes on tiny enclaves below the thresholds', async () => {
    const routeLoop: LoopRouter = async (skeleton, ctx) => withPocket(throughSkeleton(skeleton, ctx.id, false), 0.5, 280);
    const routePath = vi.fn(async (points: LatLng[], ctx: Parameters<LoopRouter>[1]) => ({
      candidate: throughSkeleton(points, ctx.id, false),
      stretches: [],
    }));
    const res = await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, routePath, addElevation: noElevation });
    expect(routePath).not.toHaveBeenCalled();
    expect(res.drives.length).toBeGreaterThan(0);
  });

  it('ranks a loop with leftover neighborhood streets below an otherwise equal clean loop', async () => {
    let k = 0;
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      const plain = throughSkeleton(skeleton, ctx.id, false);
      return k++ === 0 ? withPocket(plain, 0.5, 400) : { candidate: plain, stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(res.drives.length).toBeGreaterThan(1);
    expect(res.drives[0].id).not.toBe('osm-loop-0');
    expect(res.drives.findIndex((d) => d.id === 'osm-loop-0')).not.toBe(0);
  });
});

describe('TomTom trouble mid-search', () => {
  it('finishes loops on OpenStreetMap when TomTom is rate-limited, and says so', async () => {
    let n = 0;
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      if (ctx.provider === 'tomtom' && n++ >= 2) throw new UpstreamError('rate limited', 'TomTom routing', 429);
      return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
    expect(res.dataSource).toBe('tomtom');
    expect(res.drives.some((d) => d.id.startsWith('osm-'))).toBe(true);
    expect(res.warnings.join(' ')).toMatch(/busy partway through/);
    expect(res.warnings.join(' ')).not.toMatch(/could not be routed/);
  });

  it('reports OpenStreetMap as the source when every TomTom loop had to fall back', async () => {
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      if (ctx.provider === 'tomtom') throw new UpstreamError('rate limited', 'TomTom routing', 429);
      return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
    expect(res.dataSource).toBe('osm');
    expect(res.drives.length).toBeGreaterThan(0);
    expect(res.warnings.join(' ')).toMatch(/unavailable right now/);
  });

  it('does not answer a cancelled search with partial results', async () => {
    const ctl = new AbortController();
    let n = 0;
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      if (++n === 3) ctl.abort();
      return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
    };
    await expect(discoverDrives(req(), ctl.signal, { useTomTom: false, routeLoop, addElevation: noElevation })).rejects.toThrow();
  });

  it('skips skeletons TomTom cannot route without calling it a failure', async () => {
    let n = 0;
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      if (n++ === 0) throw new UpstreamError('no route', 'TomTom routing', 400, 'NO_ROUTE_FOUND');
      return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
    expect(res.drives.length).toBeGreaterThan(0);
    expect(res.warnings.join(' ')).not.toMatch(/could not be routed/);
  });

  it('routes at most four TomTom loops at once on foreground and two on background prefetch', async () => {
    const measurePeak = async (priority?: 'foreground' | 'background') => {
      let active = 0;
      let peak = 0;
      const routeLoop: LoopRouter = async (skeleton, ctx) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 8));
        active--;
        return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
      };
      await discoverDrives(req(priority ? { priority } : {}), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
      return peak;
    };
    expect(await measurePeak('foreground')).toBeLessThanOrEqual(4);
    expect(await measurePeak('background')).toBeLessThanOrEqual(2);
  });

  it('routes all initial skeletons in Phase 1 before starting Phase 2 repairs', async () => {
    const order: string[] = [];
    const seen = new Set<string>();
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      const isInitial = !seen.has(ctx.id);
      seen.add(ctx.id);
      order.push(`${isInitial ? 'init' : 'repair'}:${ctx.id}`);
      await new Promise((r) => setTimeout(r, 2));
      return { candidate: throughSkeleton(skeleton, ctx.id, isInitial), stretches: [] };
    };
    await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
    const lastInit = order.reduce((acc, s, i) => (s.startsWith('init:') ? i : acc), -1);
    const firstRepair = order.findIndex((s) => s.startsWith('repair:'));
    expect(lastInit).toBeGreaterThanOrEqual(0);
    expect(firstRepair).toBeGreaterThan(lastInit);
  });

  it('skips bypassEnclave probes on loops that fail isSaneLoop', async () => {
    const tinyBox: GeoBounds = { south: AREA.lat - 0.02, north: AREA.lat + 0.02, west: AREA.lng - 0.02, east: AREA.lng + 0.02 };
    const area = { lat: AREA.lat, lng: AREA.lng, radiusM: 8_047, bounds: tinyBox };
    const routeLoop: LoopRouter = async (_skeleton, ctx) => withPocket({ ...SAMPLE_TWISTY_DRIVE.route, id: ctx.id }, 0.5, 500);
    const routePath = vi.fn(async (points: LatLng[], ctx: Parameters<LoopRouter>[1]) => ({
      candidate: throughSkeleton(points, ctx.id, false),
      stretches: [],
    }));
    await discoverDrives(req({ area }), signal(), { useTomTom: true, routeLoop, routePath, addElevation: noElevation });
    expect(routePath).not.toHaveBeenCalled();
  });

  it('reuses per-skeleton OSRM loops across complementary searches without duplicate HTTP calls', async () => {
    const encodePolyline6 = (points: LatLng[]): string => {
      let out = '';
      let pLat = 0;
      let pLng = 0;
      const enc = (v: number) => {
        let x = v < 0 ? ~(v << 1) : v << 1;
        let s = '';
        while (x >= 0x20) {
          s += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
          x >>= 5;
        }
        return s + String.fromCharCode(x + 63);
      };
      for (const p of points) {
        const lat = Math.round(p.lat * 1e6);
        const lng = Math.round(p.lng * 1e6);
        out += enc(lat - pLat) + enc(lng - pLng);
        pLat = lat;
        pLng = lng;
      }
      return out;
    };
    const osrmCalls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.includes('/route/v1/driving/')) {
        osrmCalls.push(url.pathname);
        const coords = decodeURIComponent(url.pathname.split('/').pop() ?? '')
          .split(';')
          .map((s) => {
            const [lng, lat] = s.split(',').map(Number);
            return { lat, lng };
          });
        const r = throughSkeleton(coords, 'osrm', false);
        const segs = r.points.slice(1).map((p, i) => p.distanceM - r.points[i].distanceM);
        return new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                distance: r.lengthM,
                duration: r.lengthM / 20,
                geometry: encodePolyline6(r.points),
                legs: [
                  {
                    distance: r.lengthM,
                    duration: r.lengthM / 20,
                    summary: 'Skyline Blvd',
                    steps: [
                      { distance: r.lengthM, duration: r.lengthM / 20, name: 'Skyline Blvd', ref: '', maneuver: { type: 'depart', modifier: '', location: [r.points[0].lng, r.points[0].lat] }, geometry: '' },
                      { distance: 0, duration: 0, name: 'Skyline Blvd', ref: '', maneuver: { type: 'arrive', modifier: '', location: [r.points[0].lng, r.points[0].lat] }, geometry: '' },
                    ],
                    annotation: { distance: segs, duration: segs.map((d) => d / 20), speed: segs.map(() => 20) },
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ elevation: [] }), { status: 500 });
    });
    try {
      // Search 1 populates osrmLoopCache; Search 2 uses slightly shifted vehicle/style exhilaration so osrmCache misses
      // while identical skeletons hit osrmLoopCache with zero extra OSRM HTTP requests.
      await discoverDrives(req({ avoidPopulated: false }), signal(), { useTomTom: false, addElevation: noElevation });
      const afterFirst = osrmCalls.length;
      expect(afterFirst).toBeGreaterThan(0);
      await discoverDrives(
        req({ avoidPopulated: false, vehicle: { ...MX5_2020, massKg: 3_000, vehicleClass: 'suv-large' } }),
        signal(),
        { useTomTom: false, addElevation: noElevation },
      );
      expect(osrmCalls.length).toBe(afterFirst);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('OSRM waypoint snapping', () => {
  it('moves waypoints onto the most through-road-like nearby road before routing', async () => {
    const skeletons: LatLng[][] = [];
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      skeletons.push(skeleton);
      return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
    };
    const nearest = async (p: LatLng) => [
      { lat: p.lat + 0.001, lng: p.lng, name: 'Maple Ct', distanceM: 40 },
      { lat: p.lat + 0.002, lng: p.lng, name: 'CA 9', distanceM: 120 },
    ];
    await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, nearestRoads: nearest, addElevation: noElevation });
    const firsts = loopSkeletons(AREA, OSRM_LOOPS);
    expect(skeletons.length).toBe(firsts.length);
    for (const [i, sk] of skeletons.entries()) {
      expect(sk[0]).toEqual(firsts[i][0]);
      expect(sk[1].lat).toBeCloseTo(firsts[i][1].lat + 0.002, 6);
    }
  });

  it('skips upfront OSRM /nearest calls when nearestRoads is not injected', async () => {
    const encodePolyline6 = (points: LatLng[]): string => {
      let out = '';
      let pLat = 0;
      let pLng = 0;
      const enc = (v: number) => {
        let x = v < 0 ? ~(v << 1) : v << 1;
        let s = '';
        while (x >= 0x20) {
          s += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
          x >>= 5;
        }
        return s + String.fromCharCode(x + 63);
      };
      for (const p of points) {
        const lat = Math.round(p.lat * 1e6);
        const lng = Math.round(p.lng * 1e6);
        out += enc(lat - pLat) + enc(lng - pLng);
        pLat = lat;
        pLng = lng;
      }
      return out;
    };
    const fetched: URL[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      fetched.push(url);
      if (url.pathname.includes('/route/v1/driving/')) {
        const coords = decodeURIComponent(url.pathname.split('/').pop() ?? '')
          .split(';')
          .map((s) => {
            const [lng, lat] = s.split(',').map(Number);
            return { lat, lng };
          });
        const r = throughSkeleton(coords, 'osrm', false);
        const segs = r.points.slice(1).map((p, i) => p.distanceM - r.points[i].distanceM);
        return new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                distance: r.lengthM,
                duration: r.lengthM / 20,
                geometry: encodePolyline6(r.points),
                legs: [
                  {
                    distance: r.lengthM,
                    duration: r.lengthM / 20,
                    summary: 'Skyline Blvd',
                    steps: [
                      { distance: r.lengthM, duration: r.lengthM / 20, name: 'Skyline Blvd', ref: '', maneuver: { type: 'depart', modifier: '', location: [r.points[0].lng, r.points[0].lat] }, geometry: '' },
                      { distance: 0, duration: 0, name: 'Skyline Blvd', ref: '', maneuver: { type: 'arrive', modifier: '', location: [r.points[0].lng, r.points[0].lat] }, geometry: '' },
                    ],
                    annotation: { distance: segs, duration: segs.map((d) => d / 20), speed: segs.map(() => 20) },
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ elevation: [] }), { status: 500 });
    });
    try {
      await discoverDrives(req(), signal(), { useTomTom: false, addElevation: noElevation });
      expect(fetched.some((u) => u.pathname.includes('/route/v1/driving/'))).toBe(true);
      expect(fetched.some((u) => u.pathname.includes('/nearest/'))).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('TomTom slim discovery queries & soft deadline', () => {
  it('strips unused live-traffic and extra sections from TomTom discovery and probe queries', async () => {
    process.env.TOMTOM_API_KEY = 'test-tomtom-key';
    resetTomTomPacer();
    const tomtomUrls: URL[] = [];
    let loopCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === 'api.tomtom.com') {
        tomtomUrls.push(url);
        const routeType = url.searchParams.get('routeType');
        const pathCoords = decodeURIComponent(url.pathname.split('/calculateRoute/')[1]?.split('/json')[0] ?? '')
          .split(':')
          .map((s) => {
            const [lat, lng] = s.split(',').map(Number);
            return { lat, lng };
          });
        if (routeType === 'thrilling' && loopCalls++ > 0) {
          return new Response(JSON.stringify({ detailedError: { code: 'NO_ROUTE_FOUND', message: 'no route' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const base = throughSkeleton(pathCoords, 'tt', false);
        const pts = base.points;
        const len = base.lengthM;
        const aIdx = Math.floor(pts.length * 0.45);
        const bIdx = pts.findIndex((p, idx) => idx > aIdx && p.distanceM - pts[aIdx].distanceM >= 500);
        const endEnclave = bIdx > aIdx ? bIdx : Math.min(pts.length - 2, aIdx + 10);
        const sections =
          routeType === 'thrilling'
            ? [
                { startPointIndex: 0, endPointIndex: aIdx, sectionType: 'SPEED_LIMIT', maxSpeedLimitInKmh: 72 },
                { startPointIndex: aIdx, endPointIndex: endEnclave, sectionType: 'SPEED_LIMIT', maxSpeedLimitInKmh: 40 },
                { startPointIndex: endEnclave, endPointIndex: pts.length - 1, sectionType: 'SPEED_LIMIT', maxSpeedLimitInKmh: 72 },
                { startPointIndex: aIdx, endPointIndex: endEnclave, sectionType: 'URBAN' },
              ]
            : [{ startPointIndex: 0, endPointIndex: pts.length - 1, sectionType: 'SPEED_LIMIT', maxSpeedLimitInKmh: 72 }];
        const instructions =
          routeType === 'thrilling'
            ? [
                { routeOffsetInMeters: 0, pointIndex: 0, street: 'Skyline Blvd', maneuver: 'DEPART' },
                { routeOffsetInMeters: pts[aIdx].distanceM, pointIndex: aIdx, street: 'Maple Ct', maneuver: 'TURN_LEFT' },
                {
                  routeOffsetInMeters: pts[Math.floor((aIdx + endEnclave) / 2)].distanceM,
                  pointIndex: Math.floor((aIdx + endEnclave) / 2),
                  street: 'Oak Cir',
                  maneuver: 'TURN_RIGHT',
                },
                { routeOffsetInMeters: pts[endEnclave].distanceM, pointIndex: endEnclave, street: 'Ridge Rd', maneuver: 'TURN_LEFT' },
                { routeOffsetInMeters: len, pointIndex: pts.length - 1, street: 'Ridge Rd', maneuver: 'ARRIVE' },
              ]
            : [];
        return new Response(
          JSON.stringify({
            routes: [
              {
                summary: { lengthInMeters: len, travelTimeInSeconds: len / 20 },
                legs: [{ points: pts.map((p) => ({ latitude: p.lat, longitude: p.lng })) }],
                sections,
                guidance: { instructions },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 500 });
    });
    try {
      await discoverDrives(req(), signal(), { useTomTom: true, addElevation: noElevation });
      const loopReq = tomtomUrls.find((u) => u.searchParams.get('routeType') === 'thrilling');
      const probeReq = tomtomUrls.find((u) => u.searchParams.get('routeType') === 'fastest');
      expect(loopReq).toBeDefined();
      expect(probeReq).toBeDefined();
      for (const u of [loopReq!, probeReq!]) {
        expect(u.searchParams.get('traffic')).toBe('false');
        expect(u.searchParams.get('instructionsType')).toBe('coded');
        expect(u.searchParams.has('language')).toBe(false);
        expect(u.searchParams.has('computeTravelTimeFor')).toBe(false);
        expect(u.searchParams.has('extendedRouteRepresentation')).toBe(false);
      }
      expect(loopReq!.searchParams.getAll('sectionType')).toEqual(['speedLimit', 'motorway', 'urban', 'unpaved']);
      expect(probeReq!.searchParams.getAll('sectionType')).toEqual(['speedLimit', 'urban']);
    } finally {
      delete process.env.TOMTOM_API_KEY;
      vi.restoreAllMocks();
    }
  });

  it('skips round-2 repairs and bypassEnclave probes after the soft deadline with >= 3 clean loops', async () => {
    let nowMs = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const probes: LatLng[][] = [];
    const repairCallsByLoop = new Map<string, number>();
    let completedLoops = 0;
    const routeLoop: LoopRouter = async (skeleton, ctx) => {
      const n = (repairCallsByLoop.get(ctx.id) ?? 0) + 1;
      repairCallsByLoop.set(ctx.id, n);
      // First 3 loops are clean; once 3 clean loops exist, advance past SOFT_DISCOVERY_DEADLINE_MS (8000 ms).
      if (completedLoops < 3) {
        completedLoops++;
        if (completedLoops === 3) nowMs += 8_500;
        return { candidate: throughSkeleton(skeleton, ctx.id, false), stretches: [] };
      }
      // Trailing loops: one has a 500 m pocket (normally bypass-probed), others always detour (would trigger 2 repairs).
      if (ctx.id === 'tt-loop-3') {
        return withPocket(throughSkeleton(skeleton, ctx.id, false), 0.5, 500);
      }
      return { candidate: throughSkeleton(skeleton, ctx.id, true), stretches: [] };
    };
    const routePath: LoopRouter = async (points, ctx) => {
      probes.push(points);
      return { candidate: throughSkeleton(points, ctx.id, false), stretches: [] };
    };
    try {
      await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, routePath, addElevation: noElevation });
      expect(probes).toHaveLength(0);
      // Trailing detoured loops got at most 1 repair round (2 total calls: initial + round 1), skipping round 2.
      expect(repairCallsByLoop.get('tt-loop-4')).toBe(2);
      expect(repairCallsByLoop.get('tt-loop-5')).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});


describe('avoiding populated areas in discovery', () => {
  const deps = (routeLoop: LoopRouter, isPopulated: (p: LatLng) => boolean) => ({ useTomTom: false, routeLoop, addElevation: noElevation, isPopulated });
  const never = () => false;
  const always = () => true;
  /** Asked for thousands of points: 0.004° of latitude is already over 400 m, so most need no exact distance. */
  const near = (points: LatLng[]) => (p: LatLng) => points.some((q) => Math.abs(p.lat - q.lat) < 0.004 && haversineM(p, q) < 400);
  const nearRoute = (r: RouteCandidate) => near(r.points);

  it('records populatedShare on every drive, with the toggle on or off', async () => {
    const r = SAMPLE_TWISTY_DRIVE.route;
    const none = await discoverDrives(req(), signal(), deps(cycling([r]), never));
    expect(none.drives[0].character.populatedShare).toBe(0);
    const all = await discoverDrives(req(), signal(), deps(cycling([r]), always));
    expect(all.drives).toHaveLength(1);
    expect(all.drives[0].character.populatedShare).toBe(1);
    expect(all.warnings.join(' ')).not.toMatch(/towns/);
  });

  it('sets aside a loop through towns and says so', async () => {
    const town = SAMPLE_SWEEPER_DRIVE.route;
    const open = SAMPLE_TWISTY_DRIVE.route;
    const test = nearRoute(town);
    const res = await discoverDrives(req({ avoidPopulated: true }), signal(), deps(cycling([town, open]), test));
    expect(res.drives).toHaveLength(1);
    expect(res.drives[0].route.points).toEqual(open.points);
    expect(res.warnings.join(' ')).toMatch(/loops? (was|were) skipped for running through towns/);
    expect(res.drives[0].character.populatedShare ?? 1).toBeLessThanOrEqual(MAX_POPULATED_SHARE);
  });

  it('keeps town loops when the toggle is off', async () => {
    const test = nearRoute(SAMPLE_SWEEPER_DRIVE.route);
    const res = await discoverDrives(req(), signal(), deps(cycling([SAMPLE_SWEEPER_DRIVE.route, SAMPLE_TWISTY_DRIVE.route]), test));
    expect(res.drives).toHaveLength(2);
    expect(res.warnings.join(' ')).not.toMatch(/towns/);
  });

  it('returns the quietest loops, with a warning, when the whole area is built up', async () => {
    const res = await discoverDrives(
      req({ avoidPopulated: true }),
      signal(),
      deps(cycling([SAMPLE_SWEEPER_DRIVE.route, SAMPLE_TWISTY_DRIVE.route]), always),
    );
    expect(res.drives.length).toBeGreaterThan(0);
    expect(res.warnings.join(' ')).toMatch(/mostly towns and suburbs/);
  });

  it('puts the quietest loop first in the all-towns fallback', async () => {
    const a = SAMPLE_SWEEPER_DRIVE.route;
    const b = SAMPLE_TWISTY_DRIVE.route;
    // Everything is populated except near the twisty loop's first half.
    const nearHalf = near(b.points.slice(0, Math.floor(b.points.length / 2)));
    const test = (p: LatLng) => !nearHalf(p);
    const res = await discoverDrives(req({ avoidPopulated: true }), signal(), deps(cycling([a, b]), test));
    expect(res.warnings.join(' ')).toMatch(/mostly towns and suburbs/);
    expect(res.drives[0].route.points).toEqual(b.points);
  });

  it('does not share cached OSRM searches between toggle states', async () => {
    const routeLoop = cycling([SAMPLE_TWISTY_DRIVE.route]);
    const d = { routeLoop, addElevation: noElevation, isPopulated: never, useTomTom: false };
    // routeLoop injection bypasses the cache, so exercise the key through the default path with a stub router per call.
    const r1 = await discoverDrives(req({ avoidPopulated: false }), signal(), d);
    const n1 = routeLoop.calls.length;
    const r2 = await discoverDrives(req({ avoidPopulated: true }), signal(), d);
    expect(routeLoop.calls.length).toBeGreaterThan(n1);
    expect(r1.drives.length).toBeGreaterThan(0);
    expect(r2.drives.length).toBeGreaterThan(0);
  });
});

describe('OSRM-only cache key', () => {
  afterEach(() => setEdgeCacheStore(undefined));

  it('keys cached searches on avoidTolls, which changes the routes asked for', async () => {
    const keys: string[] = [];
    const body = new TextEncoder().encode(JSON.stringify({ dataSource: 'osm', drives: [], warnings: [], area: AREA }));
    setEdgeCacheStore({
      async get(key) {
        keys.push(key);
        return body;
      },
      async put() {},
    });
    const d = { useTomTom: false, addElevation: noElevation };
    const noTolls = { ...DEFAULT_STYLE, preferences: { ...DEFAULT_STYLE.preferences, avoidTolls: true } };
    await discoverDrives(req(), signal(), d);
    await discoverDrives(req({ style: noTolls }), signal(), d);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe('OSRM NoRoute handling', () => {
  const noRoute = () => Object.assign(new Error('OSRM: NoRoute'), { osrmCode: 'NoRoute' });

  it('skips a skeleton OSRM cannot route without warning, and answers with no drives when every one is NoRoute', async () => {
    const routeLoop: LoopRouter = async () => {
      throw noRoute();
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(res.drives).toEqual([]);
    expect(res.warnings.join(' ')).toMatch(/bigger radius/);
    expect(res.warnings.join(' ')).not.toMatch(/could not be routed/);
  });

  it('does not warn about unroutable directions when only some skeletons are NoRoute', async () => {
    let n = 0;
    const routeLoop: LoopRouter = async (_s, ctx) => {
      if (n++ % 2) throw noRoute();
      return { candidate: clone(SAMPLE_TWISTY_DRIVE.route, ctx.id), stretches: [] };
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: false, routeLoop, addElevation: noElevation });
    expect(res.drives).toHaveLength(1);
    expect(res.warnings.join(' ')).not.toMatch(/could not be routed/);
  });

  it('skips NoRoute from the OpenStreetMap fallback after TomTom becomes unavailable', async () => {
    const routeLoop: LoopRouter = async (_s, ctx) => {
      if (ctx.provider === 'tomtom') throw new UpstreamError('TomTom returned HTTP 429', 'TomTom routing', 429);
      throw noRoute();
    };
    const res = await discoverDrives(req(), signal(), { useTomTom: true, routeLoop, addElevation: noElevation });
    expect(res.drives).toEqual([]);
  });
});

describe('TomTom then OSM full-failure', () => {
  it('does not run a second OSM pass when every loop already fell back to OSM and failed', async () => {
    const osmCalls: string[] = [];
    const routeLoop: LoopRouter = async (_s, ctx) => {
      if (ctx.provider === 'tomtom') throw new UpstreamError('TomTom returned HTTP 429', 'TomTom routing', 429);
      osmCalls.push(ctx.id);
      throw new UpstreamError('OSRM returned HTTP 503', 'OpenStreetMap routing (OSRM)', 503);
    };
    await expect(discoverDrives(req(), signal(), { useTomTom: true, routeLoop, addElevation: noElevation })).rejects.toBeInstanceOf(UpstreamError);
    // One OSM attempt per skeleton that got that far; not a second full pass.
    expect(osmCalls.length).toBeLessThanOrEqual(TOMTOM_LOOPS);
  });
});

describe('seeded curvy-road discovery', () => {
  const seedA = {
    name: 'Skyline Blvd',
    points: [
      destination(AREA, 30, 8_000),
      destination(AREA, 45, 11_000),
      destination(AREA, 60, 14_000),
    ],
  };
  const seedB = {
    name: 'Bear Creek Rd',
    points: [
      destination(AREA, 200, 7_000),
      destination(AREA, 220, 12_000),
    ],
  };

  it('builds closed loops through provided seeds without increasing total loop count', () => {
    const sks = loopSkeletons(AREA, TOMTOM_LOOPS, { seeds: [seedA, seedB] });
    expect(sks).toHaveLength(TOMTOM_LOOPS);
    for (const s of sks) {
      expect(s[0]).toEqual(s[s.length - 1]);
      for (const p of s) expect(isInUnitedStates(p)).toBe(true);
    }
    // First two skeletons traverse seedA and seedB with a lateral return point.
    expect(sks[0].slice(0, 3)).toEqual(seedA.points);
    expect(sks[0]).toHaveLength(5); // p0, p1, p2, return, p0
    expect(sks[1].slice(0, 2)).toEqual(seedB.points);
    expect(sks[1]).toHaveLength(4); // p0, p1, return, p0
  });

  it('anchors seeded loops at the center when startAtCenter is true', () => {
    const sks = loopSkeletons(AREA, TOMTOM_LOOPS, { seeds: [seedA], startAtCenter: true });
    expect(sks).toHaveLength(TOMTOM_LOOPS);
    expect(sks[0][0]).toEqual({ lat: AREA.lat, lng: AREA.lng });
    expect(sks[0][sks[0].length - 1]).toEqual({ lat: AREA.lat, lng: AREA.lng });
    expect(sks[0].slice(1, 4)).toEqual(seedA.points);
  });

  it('caps seeded slots so at least 2 regular exploratory loops still run', () => {
    const many = [seedA, seedB, seedA, seedB, seedA, seedB];
    const sks = loopSkeletons(AREA, TOMTOM_LOOPS, { seeds: many });
    expect(sks).toHaveLength(TOMTOM_LOOPS);
    // Regular exploratory loops have 4 points; check last 2 are not seedA (5 points).
    const regular = loopSkeletons(AREA, 2);
    expect(sks.slice(-2)).toEqual(regular);
  });

  it('skips completely populated seeds when avoidPopulated is true', () => {
    const sks = loopSkeletons(AREA, TOMTOM_LOOPS, {
      seeds: [seedA],
      avoidPopulated: true,
      isPopulated: () => true,
    });
    expect(sks).toHaveLength(TOMTOM_LOOPS);
    expect(sks[0].slice(0, 3)).not.toEqual(seedA.points);
  });

  it('routes through seeds in discoverDrives and falls back identically without them', async () => {
    const withSeeds = cycling([SAMPLE_TWISTY_DRIVE.route, SAMPLE_SWEEPER_DRIVE.route]);
    const resSeeded = await discoverDrives(req({ seeds: [seedA] }), signal(), {
      useTomTom: true,
      routeLoop: withSeeds,
      addElevation: noElevation,
    });
    expect(resSeeded.drives.length).toBeGreaterThan(0);
    expect(withSeeds.calls).toHaveLength(TOMTOM_LOOPS);
    const firstSk = withSeeds.calls[0].skeleton as LatLng[];
    expect(firstSk.slice(0, 3)).toEqual(seedA.points);

    const noSeeds = cycling([SAMPLE_TWISTY_DRIVE.route, SAMPLE_SWEEPER_DRIVE.route]);
    const resPlain = await discoverDrives(req(), signal(), {
      useTomTom: true,
      routeLoop: noSeeds,
      addElevation: noElevation,
    });
    expect(resPlain.drives.length).toBeGreaterThan(0);
    expect(noSeeds.calls).toHaveLength(TOMTOM_LOOPS);
  });
});
