/** Per-trip local clock and per-route zone resolver: same answers as the per-point Intl path, far fewer Intl calls. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { haversineM } from '../../src/shared/geo';
import type { LatLng, RoutePoint } from '../../src/shared/types';
import { localTimeAtLight, routeZoneResolver, timeRegime, timeZoneAt } from './signalEstimates';
import { createLocalClock, localTimeAt, usTimeZoneAt, utcOffsetMs } from './simulatedTraffic';

afterEach(() => vi.restoreAllMocks());

const PALO_ALTO = { lat: 37.4419, lng: -122.143 };
const DENVER = { lat: 39.7392, lng: -104.9903 };
const NYC = { lat: 40.758, lng: -73.9855 };

/** A straight two-point route. */
function line(from: LatLng, to: LatLng) {
  const lengthM = haversineM(from, to);
  const points = [
    { ...from, distanceM: 0 },
    { ...to, distanceM: lengthM },
  ] as RoutePoint[];
  return { points, lengthM };
}

describe('utcOffsetMs', () => {
  it('returns standard and daylight offsets', () => {
    expect(utcOffsetMs('America/Los_Angeles', Date.UTC(2026, 0, 15, 12))).toBe(-8 * 3600_000);
    expect(utcOffsetMs('America/Los_Angeles', Date.UTC(2026, 6, 15, 12))).toBe(-7 * 3600_000);
    expect(utcOffsetMs('America/Phoenix', Date.UTC(2026, 6, 15, 12))).toBe(-7 * 3600_000);
    expect(utcOffsetMs('UTC', Date.UTC(2026, 6, 15, 12, 0, 0, 999))).toBe(0);
  });
});

describe('createLocalClock', () => {
  it('matches the per-call formatter every 7 minutes across the spring-forward and fall-back switches', () => {
    const clock = createLocalClock();
    for (const startUtc of [Date.UTC(2026, 2, 8, 6), Date.UTC(2026, 10, 1, 5)]) {
      for (let ms = startUtc; ms < startUtc + 8 * 3600_000; ms += 7 * 60_000) {
        for (const p of [PALO_ALTO, DENVER, NYC]) {
          const d = new Date(ms + 13_000);
          const { hour, weekday } = clock(d, usTimeZoneAt(p));
          const ref = localTimeAt(d, p);
          expect({ hour, weekday }).toEqual({ hour: ref.hour, weekday: ref.weekday });
        }
      }
    }
  });

  it('makes one Intl call per zone and quarter hour, not one per lookup', () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const clock = createLocalClock();
    const t0 = Date.UTC(2026, 4, 5, 15);
    for (let i = 0; i < 500; i++) clock(new Date(t0 + i * 1_000), 'America/Chicago'); // 500 lights within 8.3 min
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('routeZoneResolver', () => {
  it('uses one zone for a single-zone route and checks every light on a zone-crossing route', () => {
    const local = line(PALO_ALTO, { lat: 37.55, lng: -122.31 });
    const zoneAt = routeZoneResolver(local);
    expect(zoneAt(NYC)).toBe('America/Los_Angeles'); // constant: no lookup per light
    const crossing = line({ lat: 39.1, lng: -85.6 }, { lat: 39.1, lng: -87.9 }); // Indiana -> Illinois
    const perLight = routeZoneResolver(crossing);
    expect(perLight(NYC)).toBe('America/New_York');
    expect(perLight(DENVER)).toBe('America/Denver');
  });

  it('falls back to per-light lookups when probing would cost more than the lights', () => {
    const route = line(PALO_ALTO, { lat: 37.6, lng: -121.0 });
    expect(routeZoneResolver(route, 2)(NYC)).toBe(timeZoneAt(NYC));
  });

  it('regimes agree with localTimeAtLight', () => {
    const d = new Date(Date.UTC(2026, 4, 6, 15, 30)); // Wed 08:30 in Los Angeles
    const ref = localTimeAtLight(d, PALO_ALTO);
    expect(ref.regime).toBe('am-peak');
    expect(timeRegime(ref.hour, ref.weekday)).toBe(ref.regime);
  });
});
