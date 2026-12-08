import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LatLng } from '../../src/shared/types';
import { kmhToMs, mphToMs } from '../../src/shared/units';
import { resetBreakers } from './routingShared';
import {
  fetchValhallaRoutes,
  mapValhallaManeuver,
  normalizeValhallaRoute,
  valhallaConfigured,
  type ValhallaTrip,
} from './valhalla';

function encodePolyline6(coords: LatLng[]): string {
  let lastLat = 0;
  let lastLng = 0;
  let out = '';
  const encodeSigned = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const p of coords) {
    const lat = Math.round(p.lat * 1e6);
    const lng = Math.round(p.lng * 1e6);
    encodeSigned(lat - lastLat);
    encodeSigned(lng - lastLng);
    lastLat = lat;
    lastLng = lng;
  }
  return out;
}

describe('valhalla', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.VALHALLA_BASE_URL;
    delete process.env.VALHALLA_API_KEY;
    resetBreakers();
  });

  it('reports configuration state from VALHALLA_BASE_URL and respects the circuit breaker', async () => {
    expect(valhallaConfigured()).toBe(false);
    process.env.VALHALLA_BASE_URL = '   ';
    expect(valhallaConfigured()).toBe(false);
    process.env.VALHALLA_BASE_URL = 'https://valhalla.example.test/';
    expect(valhallaConfigured()).toBe(true);

    vi.stubGlobal('fetch', vi.fn(async () => new Response('forbidden', { status: 403 })));
    await expect(
      fetchValhallaRoutes([
        { lat: 37.4419, lng: -122.143 },
        { lat: 37.45, lng: -122.15 },
      ]),
    ).rejects.toThrow();
    expect(valhallaConfigured()).toBe(false);
  });

  it('posts costing options, alternates, and optional API key to /route', async () => {
    process.env.VALHALLA_BASE_URL = 'https://valhalla.example.test/';
    process.env.VALHALLA_API_KEY = 'secret-valhalla-key';

    const shape = encodePolyline6([
      { lat: 37.4419, lng: -122.143 },
      { lat: 37.45, lng: -122.15 },
    ]);
    const trip: ValhallaTrip = {
      units: 'kilometers',
      summary: { length: 1.1, time: 90 },
      legs: [
        {
          shape,
          summary: { length: 1.1, time: 90 },
          maneuvers: [
            { type: 1, instruction: 'Drive north on Main St.', street_names: ['Main Street'], length: 1.1, time: 90, begin_shape_index: 0, end_shape_index: 1 },
            { type: 4, instruction: 'You have arrived.', length: 0, time: 0, begin_shape_index: 1, end_shape_index: 1 },
          ],
        },
      ],
    };

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ trip, alternates: [{ trip }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const routes = await fetchValhallaRoutes(
      [
        { lat: 37.4419, lng: -122.143 },
        { lat: 37.45, lng: -122.15 },
      ],
      { avoidHighways: true, avoidTolls: true, avoidUnpaved: true, alternatives: 2 },
    );

    expect(routes).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://valhalla.example.test/route?api_key=secret-valhalla-key');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('secret-valhalla-key');
    const parsed = JSON.parse(String(init.body));
    expect(parsed.costing).toBe('auto');
    expect(parsed.costing_options.auto).toEqual({
      use_highways: 0,
      use_tolls: 0,
      exclude_unpaved: true,
    });
    expect(parsed.alternates).toBe(2);
  });

  it('normalizes polyline6 geometry, maneuvers, road sections (motorway/urban/toll/unpaved), and speed limits', () => {
    const leg1Coords: LatLng[] = [
      { lat: 37.4, lng: -122.15 },
      { lat: 37.4045, lng: -122.15 }, // ~500m urban
      { lat: 37.4225, lng: -122.15 }, // ~2000m motorway toll
    ];
    const leg2Coords: LatLng[] = [
      { lat: 37.4225, lng: -122.15 },
      { lat: 37.4315, lng: -122.15 }, // ~1000m unpaved rural
    ];

    const trip: ValhallaTrip = {
      units: 'kilometers',
      summary: { length: 3.5, time: 210, has_toll: true, has_highway: true },
      legs: [
        {
          shape: encodePolyline6(leg1Coords),
          summary: { length: 2.5, time: 130, has_toll: true, has_highway: true },
          maneuvers: [
            {
              type: 1,
              instruction: 'Drive north on Page Mill Road.',
              street_names: ['Page Mill Road'],
              length: 0.5,
              time: 50,
              begin_shape_index: 0,
              end_shape_index: 1,
              speed_limit: 40, // 40 km/h posted
            },
            {
              type: 25,
              instruction: 'Merge onto I-280 North.',
              street_names: ['Junipero Serra Freeway', 'I 280'],
              length: 2.0,
              time: 80,
              begin_shape_index: 1,
              end_shape_index: 2,
              highway: true,
              toll: true,
            },
            {
              type: 4,
              instruction: 'Waypoint.',
              length: 0,
              time: 0,
              begin_shape_index: 2,
              end_shape_index: 2,
            },
          ],
        },
        {
          shape: encodePolyline6(leg2Coords),
          summary: { length: 1.0, time: 80 },
          maneuvers: [
            {
              type: 15,
              instruction: 'Turn left onto Fire Trail.',
              street_names: ['Fire Trail'],
              length: 1.0,
              time: 80,
              begin_shape_index: 0,
              end_shape_index: 1,
              rough: true,
            },
            {
              type: 4,
              instruction: 'Arrive at your destination.',
              length: 0,
              time: 0,
              begin_shape_index: 1,
              end_shape_index: 1,
            },
          ],
        },
      ],
    };

    const departure = new Date('2026-06-01T15:00:00Z');
    const normalized = normalizeValhallaRoute(trip, { id: 'val-1', flavor: 'fastest', departure });
    const { candidate, stretches, estimatedLimitM } = normalized;

    expect(candidate.id).toBe('val-1');
    expect(candidate.flavor).toBe('fastest');
    expect(candidate.dataSource).toBe('simulated');
    expect(candidate.points).toHaveLength(4); // shared leg junction vertex deduped
    expect(candidate.lengthM).toBeGreaterThan(3300);
    expect(candidate.travelTimeS).toBe(210);
    expect(stretches).toHaveLength(3);
    expect(stretches[1].ref).toBe('I-280');

    // Road sections cover motorway, urban, toll, and unpaved overlays.
    expect(candidate.roadSections.some((s) => s.kind === 'urban')).toBe(true);
    expect(candidate.roadSections.some((s) => s.kind === 'motorway')).toBe(true);
    expect(candidate.roadSections.some((s) => s.kind === 'toll')).toBe(true);
    expect(candidate.roadSections.some((s) => s.kind === 'unpaved')).toBe(true);

    // Posted speed_limit (40 km/h) preserved on first stretch and excluded from estimatedLimitM.
    expect(candidate.speedLimits[0].limitMs).toBeCloseTo(kmhToMs(40), 2);
    expect(candidate.speedLimits.some((s) => s.limitMs >= mphToMs(55))).toBe(true);
    expect(estimatedLimitM).toBeGreaterThan(2500);
    expect(estimatedLimitM).toBeLessThan(candidate.lengthM);

    // Maneuvers include depart, merge, waypoint, turn-left (likelyStop), arrive.
    expect(candidate.maneuvers.map((m) => m.type)).toEqual(['depart', 'merge', 'waypoint', 'turn-left', 'arrive']);
    expect(candidate.maneuvers[3].likelyStop).toBe(true);
    expect(candidate.maneuvers.at(-1)!.distanceM).toBe(candidate.lengthM);
    expect(mapValhallaManeuver(26)).toBe('roundabout');
    expect(mapValhallaManeuver(12)).toBe('uturn');
    expect(mapValhallaManeuver(20)).toBe('exit');
  });
});
