// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_DRIVE_CENTER, SAMPLE_DRIVE_RESPONSE } from '../../shared/fixtures/drives';
import { MX5_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { DriveDiscoveryRequest, DriveDiscoveryResponse } from '../../shared/types';
import {
  adaptCachedResponse,
  clearDiscoveryCache,
  DISCOVERY_CACHE_MAX_ENTRIES,
  DISCOVERY_CACHE_TTL_MS,
  discoveryCacheKey,
  getCachedDiscovery,
  isCacheableDiscovery,
  putCachedDiscovery,
  setDiscoveryCacheClock,
} from './discoveryCache';

const STYLE = DEFAULT_STYLE;

const req = (over: Partial<DriveDiscoveryRequest> = {}): DriveDiscoveryRequest => ({
  area: { lat: SAMPLE_DRIVE_CENTER.lat, lng: SAMPLE_DRIVE_CENTER.lng, radiusM: 32_000, label: 'Here' },
  vehicle: MX5_2020,
  style: STYLE,
  avoidUnpaved: true,
  avoidPopulated: false,
  startAtCenter: false,
  ...over,
});

let clock = 1_000_000;
beforeEach(() => {
  clock = 1_000_000;
  setDiscoveryCacheClock(() => clock);
  clearDiscoveryCache();
});
afterEach(() => {
  setDiscoveryCacheClock(undefined);
  clearDiscoveryCache();
  vi.restoreAllMocks();
});

describe('discoveryCache', () => {
  it('returns what was stored for the same request', () => {
    expect(getCachedDiscovery(req())).toBeUndefined();
    putCachedDiscovery(req(), SAMPLE_DRIVE_RESPONSE);
    expect(getCachedDiscovery(req())?.drives).toHaveLength(SAMPLE_DRIVE_RESPONSE.drives.length);
  });

  it('expires entries after the 30-minute TTL', () => {
    putCachedDiscovery(req(), SAMPLE_DRIVE_RESPONSE);
    clock += DISCOVERY_CACHE_TTL_MS - 1;
    expect(getCachedDiscovery(req())).toBeDefined();
    clock += 2;
    expect(getCachedDiscovery(req())).toBeUndefined();
  });

  it('is sensitive to every input the server reads', () => {
    const base = discoveryCacheKey(req());
    const area = req().area;
    const differs: Array<[string, DriveDiscoveryRequest]> = [
      ['center', req({ area: { ...area, lat: area.lat + 0.001 } })],
      ['radius', req({ area: { ...area, radiusM: area.radiusM + 500 } })],
      ['bounds', req({ area: { ...area, bounds: { south: 37, west: -122.2, north: 37.3, east: -121.8 } } })],
      ['avoidPopulated', req({ avoidPopulated: true })],
      ['avoidUnpaved', req({ avoidUnpaved: false })],
      ['startAtCenter', req({ startAtCenter: true })],
      ['vehicle', req({ vehicle: { ...MX5_2020, id: 'other-car' } })],
      ['tolls', req({ style: { ...STYLE, preferences: { ...STYLE.preferences, avoidTolls: true } } })],
    ];
    for (const [name, r] of differs) expect(discoveryCacheKey(r), name).not.toBe(base);
  });

  it('ignores differences the server does not use (label, sub-11 m center jitter, style level)', () => {
    const base = discoveryCacheKey(req());
    const area = req().area;
    expect(discoveryCacheKey(req({ area: { ...area, label: 'Elsewhere' } }))).toBe(base);
    expect(discoveryCacheKey(req({ area: { ...area, lat: area.lat + 0.00002 } }))).toBe(base);
    expect(discoveryCacheKey(req({ style: withExhilaration(STYLE, 90) }))).toBe(base);
  });

  it('keeps at most 10 entries, dropping the oldest', () => {
    for (let i = 0; i < DISCOVERY_CACHE_MAX_ENTRIES + 3; i++) {
      putCachedDiscovery(req({ area: { ...req().area, radiusM: 10_000 + i * 1000 } }), SAMPLE_DRIVE_RESPONSE);
    }
    expect(getCachedDiscovery(req({ area: { ...req().area, radiusM: 10_000 } }))).toBeUndefined();
    expect(getCachedDiscovery(req({ area: { ...req().area, radiusM: 10_000 + 12 * 1000 } }))).toBeDefined();
  });

  it('survives unavailable or full sessionStorage', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    putCachedDiscovery(req(), SAMPLE_DRIVE_RESPONSE);
    expect(getCachedDiscovery(req())).toBeDefined(); // still served from memory
  });

  it('only keeps complete answers', () => {
    expect(isCacheableDiscovery(SAMPLE_DRIVE_RESPONSE)).toBe(true);
    expect(isCacheableDiscovery({ ...SAMPLE_DRIVE_RESPONSE, drives: [] })).toBe(false);
    expect(isCacheableDiscovery({ ...SAMPLE_DRIVE_RESPONSE, warnings: ["TomTom's twisty-road routing was busy partway through, so..."] })).toBe(false);
    const noElev: DriveDiscoveryResponse = {
      ...SAMPLE_DRIVE_RESPONSE,
      drives: SAMPLE_DRIVE_RESPONSE.drives.map((d) => ({ ...d, character: { ...d.character, elevationKnown: false } })),
    };
    expect(isCacheableDiscovery(noElev)).toBe(false);
  });

  it('re-labels a hit for the request that asked (exact center for radius searches)', () => {
    const asked = req({ area: { ...req().area, lat: req().area.lat + 0.00002, label: 'New label' } });
    const out = adaptCachedResponse(SAMPLE_DRIVE_RESPONSE, asked);
    expect(out.area.lat).toBe(asked.area.lat);
    expect(out.area.label).toBe('New label');
  });
});
