import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_DRIVE_CENTER, SAMPLE_TWISTY_DRIVE } from '../../src/shared/fixtures/drives';
import { DEFAULT_STYLE } from '../../src/shared/style';
import type { RouteCandidate } from '../../src/shared/types';

// Elevation for the first three loops is instant; the rest never answer (a hung upstream).
vi.mock('./elevation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./elevation')>()),
  addElevation: vi.fn(async (cands: RouteCandidate[]) => {
    const c = cands[0];
    if (!/-loop-[012]$/.test(c.id)) return new Promise<string | undefined>(() => undefined);
    for (const p of c.points) p.elevationM = 100 + p.distanceM / 100;
    return undefined;
  }),
}));

const { discoverDrives, ELEVATION_TAIL_GRACE_MS, resetDriveDiscoveryState, TOMTOM_LOOPS } = await import('./driveDiscovery');
const { UpstreamError } = await import('./routingShared');
type LoopRouter = import('./driveDiscovery').LoopRouter;

const AREA = { ...SAMPLE_DRIVE_CENTER, radiusM: 32_000 };
const req = () => ({ area: AREA, style: DEFAULT_STYLE, avoidUnpaved: true, avoidPopulated: false });
/** A copy of the fixture route with its elevation stripped, so the mocked elevation service decides who has it. */
const clone = (r: RouteCandidate, id: string): RouteCandidate => {
  const c = { ...structuredClone(r), id };
  for (const p of c.points) delete p.elevationM;
  return c;
};

beforeEach(() => resetDriveDiscoveryState({ osrmIntervalMs: 0 }));

describe('discovery speed', () => {
  it('answers about one grace period after routing when enough loops have elevation and the rest hang', async () => {
    const routeLoop: LoopRouter = async (_s, ctx) => ({ candidate: clone(SAMPLE_TWISTY_DRIVE.route, ctx.id), stretches: [] });
    const started = Date.now();
    const res = await discoverDrives(req(), new AbortController().signal, { useTomTom: false, routeLoop });
    const took = Date.now() - started;
    expect(ELEVATION_TAIL_GRACE_MS).toBeLessThanOrEqual(1_500);
    expect(took).toBeGreaterThanOrEqual(ELEVATION_TAIL_GRACE_MS - 100);
    expect(took).toBeLessThan(ELEVATION_TAIL_GRACE_MS + 1_500);
    expect(res.drives.length).toBeGreaterThan(0);
    expect(res.warnings.join(' ')).toMatch(/only partially available/);
  });

  it('starts the OpenStreetMap pass without routing the rest of the skeletons when the first TomTom wave is all unusable', async () => {
    const providers: string[] = [];
    const routeLoop: LoopRouter = async (_s, ctx) => {
      providers.push(ctx.provider);
      if (ctx.provider === 'tomtom') throw new UpstreamError('no route', 'TomTom routing', 400, 'NO_ROUTE_FOUND');
      return { candidate: clone(SAMPLE_TWISTY_DRIVE.route, ctx.id), stretches: [] };
    };
    const res = await discoverDrives(req(), new AbortController().signal, { useTomTom: true, routeLoop, addElevation: async () => undefined });
    const tomtomCalls = providers.filter((p) => p === 'tomtom').length;
    expect(tomtomCalls).toBeLessThan(TOMTOM_LOOPS); // only the first wave (4 at once), not all six
    expect(tomtomCalls).toBeGreaterThan(0);
    expect(providers.at(-1)).toBe('osm');
    expect(res.dataSource).toBe('osm');
    expect(res.drives.length).toBeGreaterThan(0);
  });

  it('still routes every skeleton when the first TomTom wave produced a usable loop', async () => {
    let n = 0;
    const providers: string[] = [];
    const routeLoop: LoopRouter = async (_s, ctx) => {
      providers.push(ctx.provider);
      if (ctx.provider === 'tomtom' && n++ > 0) throw new UpstreamError('no route', 'TomTom routing', 400, 'NO_ROUTE_FOUND');
      return { candidate: clone(SAMPLE_TWISTY_DRIVE.route, ctx.id), stretches: [] };
    };
    await discoverDrives(req(), new AbortController().signal, { useTomTom: true, routeLoop, addElevation: async () => undefined });
    expect(providers.filter((p) => p === 'tomtom')).toHaveLength(TOMTOM_LOOPS);
  });
});
