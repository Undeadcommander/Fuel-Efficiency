// Regression tests for the Mapillary "No turn on red" lookup: evidence rules, sign geometry, back-off,
// negative caching and in-flight sharing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destination, withCumulativeDistance } from '../../src/shared/geo';
import type { LatLng, Maneuver, RouteCandidate, TrafficControl } from '../../src/shared/types';
import {
  mapillaryCacheStats,
  matchNoTurnOnRedSign,
  MAPILLARY_TIMEOUT_MS,
  populateRightOnRed,
  resetMapillaryCache,
  type MapillaryFeature,
  type MapillaryFetcher,
  type ParsedMapillarySign,
} from './signalEstimates';

const ORIGIN: LatLng = { lat: 37.4419, lng: -122.143 }; // Palo Alto

/** `distanceM` north of ORIGIN, shifted `offsetRightM` east (right of a northbound car). */
function at(distanceM: number, offsetRightM = 0): LatLng {
  const base = distanceM === 0 ? ORIGIN : destination(ORIGIN, distanceM >= 0 ? 0 : 180, Math.abs(distanceM));
  return offsetRightM === 0 ? base : destination(base, offsetRightM > 0 ? 90 : 270, Math.abs(offsetRightM));
}

function rightTurnRoute(lightM = 300): { route: RouteCandidate; light: TrafficControl } {
  const points = withCumulativeDistance([at(0), at(lightM + 300)]);
  const maneuvers: Maneuver[] = [{ distanceM: lightM, type: 'turn-right', instruction: 'Turn right', likelyStop: false }];
  const light: TrafficControl = { ...at(lightM), distanceM: lightM, kind: 'signal' };
  const lengthM = points.at(-1)!.distanceM;
  const route: RouteCandidate = {
    id: 'r',
    flavor: 'eco',
    label: 'R',
    points,
    lengthM,
    travelTimeS: 60,
    noTrafficTravelTimeS: 60,
    trafficDelayS: 0,
    departureTime: '2026-12-03T20:00:00Z',
    arrivalTime: '2026-12-03T20:01:00Z',
    traffic: [],
    speedLimits: [{ startDistanceM: 0, endDistanceM: lengthM, limitMs: 15.6 }],
    maneuvers,
    roadSections: [{ startDistanceM: 0, endDistanceM: lengthM, kind: 'urban' }],
    dataSource: 'tomtom',
    trafficControls: [light],
  };
  return { route, light };
}

const sign = (p: LatLng, dir?: number): ParsedMapillarySign => ({ lat: p.lat, lng: p.lng, alignedDirection: dir, objectValue: 'regulatory--no-turn-on-red--g1' });
const feature = (p: LatLng, dir: number): MapillaryFeature => ({ id: 's', object_value: 'regulatory--no-turn-on-red--g1', geometry: { type: 'Point', coordinates: [p.lng, p.lat] }, aligned_direction: dir });

beforeEach(() => resetMapillaryCache());
afterEach(() => {
  resetMapillaryCache();
  vi.useRealTimers();
});

describe('B7 sign geometry (aligned_direction = the direction the sign face points)', () => {
  const light = at(300);

  it('needs the sign to face the approach within 45 degrees', () => {
    expect(matchNoTurnOnRedSign([sign(at(290, 6), 180)], light, 0)).toBe(true);
    expect(matchNoTurnOnRedSign([sign(at(290, 6), 225)], light, 0)).toBe(true);
    expect(matchNoTurnOnRedSign([sign(at(290, 6), 240)], light, 0)).toBe(false); // was accepted with the 60 deg window
  });

  it('needs the sign on the approach side: up to 40 m before, at most 12 m past the light node', () => {
    expect(matchNoTurnOnRedSign([sign(at(265, 6), 180)], light, 0)).toBe(true); // 35 m before
    expect(matchNoTurnOnRedSign([sign(at(310, 6), 180)], light, 0)).toBe(true); // mast arm over the junction
    expect(matchNoTurnOnRedSign([sign(at(325, 6), 180)], light, 0)).toBe(false); // 25 m past: far side / next block
  });

  it('Market & 7th pattern: four corner signs, each facing its own approach, decide only that approach', () => {
    const corners = [sign(at(288, 10), 180), sign(at(312, 10), 270), sign(at(312, -10), 0), sign(at(288, -10), 90)];
    expect(matchNoTurnOnRedSign(corners, light, 0)).toBe(true); // the northbound approach's own sign
    const others = corners.slice(1); // without it, the other three signs say nothing about northbound
    expect(matchNoTurnOnRedSign(others, light, 0)).toBe(false);
    // Before the fix every sign within 40 m matched every approach.
    for (const brg of [0, 90, 180, 270]) expect(matchNoTurnOnRedSign([corners[0]], light, brg)).toBe(brg === 0);
  });

  it('a sign without aligned_direction decides nothing (no proximity fallback)', () => {
    expect(matchNoTurnOnRedSign([sign(at(295, 5))], light, 0)).toBe(false);
  });
});

describe('B6 absence of a sign is not evidence', () => {
  it('leaves turnOnRed undefined and caches the empty answer only briefly (30 min), signs for 6 h', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const empty = rightTurnRoute(300);
    const signed = rightTurnRoute(1_000);
    let calls = 0;
    const fetcher: MapillaryFetcher = async (url) => {
      calls++;
      const bbox = new URL(url).searchParams.get('bbox')!.split(',').map(Number);
      const centerLat = (bbox[1] + bbox[3]) / 2;
      return { data: Math.abs(centerLat - at(1_000).lat) < 1e-4 ? [feature(at(1_000, 8), 180)] : [] };
    };
    await populateRightOnRed([empty.route, signed.route], { fetcher });
    expect(empty.light.turnOnRed).toBeUndefined();
    expect(signed.light.turnOnRed).toBe('prohibited');
    expect(calls).toBe(2);

    vi.setSystemTime(Date.now() + 31 * 60_000);
    const again = [rightTurnRoute(300), rightTurnRoute(1_000)];
    await populateRightOnRed(again.map((x) => x.route), { fetcher });
    expect(calls).toBe(3); // only the empty light is asked again
    expect(again[1].light.turnOnRed).toBe('prohibited');
  });
});

describe('B8 negative cache and back-off', () => {
  const failing = (status: number) => {
    const calls: string[] = [];
    const fetcher: MapillaryFetcher = async (url) => {
      calls.push(url);
      throw Object.assign(new Error(`Mapillary HTTP ${status}`), { status });
    };
    return { fetcher, calls };
  };

  it('a failed light is not retried on every request (negative cache ~2 min)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const { fetcher, calls } = failing(500);
    await populateRightOnRed([rightTurnRoute().route], { fetcher });
    await populateRightOnRed([rightTurnRoute().route], { fetcher });
    expect(calls).toHaveLength(1);
    expect(mapillaryCacheStats().failures).toBe(1);
    vi.setSystemTime(Date.now() + 3 * 60_000);
    await populateRightOnRed([rightTurnRoute().route], { fetcher });
    expect(calls).toHaveLength(2);
  });

  it.each([
    [429, 5 * 60_000],
    [401, 15 * 60_000],
  ])('HTTP %i stops every Mapillary call for a cool-down', async (status, cooldownMs) => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const { fetcher, calls } = failing(status);
    await populateRightOnRed([rightTurnRoute(300).route], { fetcher });
    expect(calls).toHaveLength(1);
    await populateRightOnRed([rightTurnRoute(2_000).route], { fetcher }); // a different light: still no call
    expect(calls).toHaveLength(1);
    expect(mapillaryCacheStats().blockedForMs).toBeGreaterThan(cooldownMs - 1_000);
    vi.setSystemTime(Date.now() + cooldownMs + 1_000);
    await populateRightOnRed([rightTurnRoute(4_000).route], { fetcher });
    expect(calls).toHaveLength(2);
  });

  it('each call is bounded by a ~2 s time-out', () => {
    expect(MAPILLARY_TIMEOUT_MS).toBe(2_000);
  });
});

describe('B9 in-flight sharing', () => {
  it('two simultaneous requests for the same light make one call and both get the answer', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetcher: MapillaryFetcher = async () => {
      calls++;
      await gate;
      return { data: [feature(at(300, 8), 180)] };
    };
    const a = rightTurnRoute(300);
    const b = rightTurnRoute(300);
    const pa = populateRightOnRed([a.route], { fetcher });
    const pb = populateRightOnRed([b.route], { fetcher });
    release();
    await Promise.all([pa, pb]);
    expect(calls).toBe(1);
    expect(a.light.turnOnRed).toBe('prohibited');
    expect(b.light.turnOnRed).toBe('prohibited');
  });

  it('a request that stops waiting leaves the call running, and it warms the cache for the next request', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetcher: MapillaryFetcher = async () => {
      calls++;
      await gate;
      return { data: [feature(at(300, 8), 180)] };
    };
    const ac = new AbortController();
    const first = rightTurnRoute(300);
    const p = populateRightOnRed([first.route], { fetcher, signal: ac.signal });
    ac.abort();
    await p;
    expect(first.light.turnOnRed).toBeUndefined(); // it stopped waiting
    release();
    await vi.waitFor(() => expect(mapillaryCacheStats().entries).toBe(1));
    const next = rightTurnRoute(300);
    await populateRightOnRed([next.route], { fetcher });
    expect(calls).toBe(1);
    expect(next.light.turnOnRed).toBe('prohibited');
  });
});
