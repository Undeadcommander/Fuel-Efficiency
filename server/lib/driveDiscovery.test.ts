import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DRIVES_PER_SEARCH } from '../../src/shared/api';
import { SAMPLE_DRIVE_CENTER, SAMPLE_OPEN_ROAD_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../src/shared/fixtures/drives';
import { F150_2019, MX5_2020 } from '../../src/shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../src/shared/style';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import { withCumulativeDistance } from '../../src/shared/geo';
import type { RouteCandidate } from '../../src/shared/types';
import {
  discoverDrives,
  discoveryStyle,
  loopSkeletons,
  resetDriveDiscoveryState,
  type LoopRouter,
  type ValidDriveRequest,
} from './driveDiscovery';
import { UpstreamError } from './routingShared';

const AREA = { ...SAMPLE_DRIVE_CENTER, radiusM: 32_000 };
const req = (over: Partial<ValidDriveRequest> = {}): ValidDriveRequest => ({ area: AREA, style: DEFAULT_STYLE, avoidUnpaved: true, ...over });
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
  it('makes closed loops in every direction, deterministically, inside the US', () => {
    const a = loopSkeletons(AREA, 6);
    expect(a).toHaveLength(6);
    for (const s of a) {
      expect(s).toHaveLength(4);
      expect(s[0]).toEqual(s[3]);
      expect(s[0]).toEqual({ lat: AREA.lat, lng: AREA.lng });
      for (const p of s) expect(isInUnitedStates(p)).toBe(true);
    }
    expect(loopSkeletons(AREA, 6)).toEqual(a);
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
