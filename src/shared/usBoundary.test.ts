import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { allInUnitedStates, decodePolyline, encodePolyline, isInUnitedStates } from './usBoundary';
import { US_BOUNDARY_PRECISION, US_BOUNDARY_RINGS } from './usBoundaryData';
import type { LatLng } from './types';

const INSIDE_POINTS: ReadonlyArray<readonly [string, number, number]> = [
  ['Key West FL', 24.5551, -81.78],
  ['Honolulu HI', 21.3069, -157.8583],
  ['Anchorage AK', 61.2181, -149.9003],
  ['Detroit MI', 42.3314, -83.0458],
  ['San Diego CA', 32.7157, -117.1611],
  ['Seattle WA', 47.6062, -122.3321],
  ['Bangor ME', 44.8016, -68.7712],
  ['Brownsville TX', 25.9017, -97.4975],
  ['Washington DC', 38.8977, -77.0365],
  ['Chicago IL', 41.8781, -87.6298],
  ['Buffalo NY', 42.8864, -78.8784],
  ['Niagara Falls NY', 43.0962, -79.0377],
  ['El Paso TX', 31.7619, -106.485],
  ['Laredo TX', 27.5306, -99.4803],
  ['Nogales AZ', 31.3404, -110.9343],
  ['Calexico CA', 32.6789, -115.4989],
  ['Blaine WA', 48.9937, -122.7471],
  ['Juneau AK', 58.3019, -134.4197],
  ['Ketchikan AK', 55.3422, -131.6461],
  ['Unalaska AK', 53.8739, -166.5367],
  ['Hilo HI', 19.7297, -155.09],
  ['Lihue HI', 21.9811, -159.3711],
  ['Hatteras NC', 35.2196, -75.6902],
  ['Provincetown MA', 42.0584, -70.1786],
  ['Galveston TX', 29.3013, -94.7977],
  ['South Padre Island TX', 26.1118, -97.1681],
  ['Mackinac Island MI', 45.8492, -84.6189],
  ['Duluth MN', 46.7867, -92.1005],
  ['Burlington VT', 44.4759, -73.2121],
  ['Utqiagvik AK', 71.2906, -156.7886],
];

const OUTSIDE_POINTS: ReadonlyArray<readonly [string, number, number]> = [
  ['Toronto', 43.6532, -79.3832],
  ['Vancouver', 49.2827, -123.1207],
  ['Windsor ON', 42.3, -83.03],
  ['Tijuana', 32.5149, -117.0382],
  ['Monterrey', 25.6866, -100.3161],
  ['Havana', 23.1136, -82.3666],
  ['Nassau', 25.0443, -77.3504],
  ['Victoria BC', 48.4284, -123.3656],
  ['open Atlantic', 35.0, -50.0],
  ['Ciudad Juarez', 31.6904, -106.4245],
  ['Matamoros', 25.869, -97.5027],
  ['Nuevo Laredo', 27.4763, -99.5164],
  ['Mexicali', 32.6245, -115.4523],
  ['Niagara Falls ON', 43.0896, -79.0849],
  ['Montreal', 45.5017, -73.5673],
  ['Whitehorse YT', 60.7212, -135.0568],
  ['Prince Rupert BC', 54.315, -130.3208],
  ['San Juan PR', 18.4655, -66.1057],
  ['Bimini', 25.73, -79.28],
  ['Bermuda', 32.3078, -64.7505],
  ['Gulf of Mexico', 25.0, -90.0],
  ['Pacific', 30.0, -140.0],
  ['Cancun', 21.1619, -86.8515],
  ['Guam', 13.4443, 144.7937],
];

describe('usBoundary', () => {
  it.each(INSIDE_POINTS)('treats %s (%d, %d) as inside the US', (_name, lat, lng) => {
    expect(isInUnitedStates({ lat, lng })).toBe(true);
  });

  it.each(OUTSIDE_POINTS)('treats %s (%d, %d) as outside the US', (_name, lat, lng) => {
    expect(isInUnitedStates({ lat, lng })).toBe(false);
  });

  it('rejects non-finite and out-of-range coordinates', () => {
    expect(isInUnitedStates({ lat: Number.NaN, lng: -98 })).toBe(false);
    expect(isInUnitedStates({ lat: 39, lng: Number.NaN })).toBe(false);
    expect(isInUnitedStates({ lat: Number.POSITIVE_INFINITY, lng: -98 })).toBe(false);
    expect(isInUnitedStates({ lat: 39, lng: Number.NEGATIVE_INFINITY })).toBe(false);
    expect(isInUnitedStates({ lat: 95, lng: -98 })).toBe(false);
    expect(isInUnitedStates({ lat: -95, lng: -98 })).toBe(false);
    expect(isInUnitedStates({ lat: 39, lng: 200 })).toBe(false);
    expect(isInUnitedStates({ lat: 39, lng: -200 })).toBe(false);
  });

  it('checks allInUnitedStates for waypoint lists', () => {
    expect(allInUnitedStates([{ lat: 47.6062, lng: -122.3321 }, { lat: 32.7157, lng: -117.1611 }])).toBe(true);
    expect(allInUnitedStates([{ lat: 47.6062, lng: -122.3321 }, { lat: 49.2827, lng: -123.1207 }])).toBe(false);
  });

  it('matches Google reference polyline encoding and round-trips precision 4 and 5', () => {
    const refCoords: Array<[number, number]> = [
      [38.5, -120.2],
      [40.7, -120.95],
      [43.252, -126.453],
    ];
    expect(encodePolyline(refCoords, 5)).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@', 5)).toEqual(refCoords);

    const sampleCoords: Array<[number, number]> = [
      [24.5551, -81.78],
      [-33.8688, 151.2093],
      [61.2181, -149.9003],
      [53.8739, 179.5],
      [0, 0],
    ];
    for (const precision of [4, 5]) {
      const encoded = encodePolyline(sampleCoords, precision);
      const decoded = decodePolyline(encoded, precision);
      expect(decoded).toHaveLength(sampleCoords.length);
      for (let i = 0; i < sampleCoords.length; i++) {
        expect(decoded[i][0]).toBeCloseTo(sampleCoords[i][0], precision);
        expect(decoded[i][1]).toBeCloseTo(sampleCoords[i][1], precision);
      }
    }
  });

  it('keeps usBoundaryData.ts under 80 KB with valid rings', () => {
    const dataPath = new URL('./usBoundaryData.ts', import.meta.url);
    const bytes = readFileSync(dataPath).byteLength;
    expect(bytes).toBeLessThan(80 * 1024);

    expect(US_BOUNDARY_RINGS.length).toBeGreaterThan(0);
    for (const ring of US_BOUNDARY_RINGS) {
      const pts = decodePolyline(ring, US_BOUNDARY_PRECISION);
      expect(pts.length).toBeGreaterThanOrEqual(3);
      for (const [lat, lng] of pts) {
        expect(Number.isFinite(lat)).toBe(true);
        expect(Number.isFinite(lng)).toBe(true);
        expect(lat).toBeGreaterThanOrEqual(18);
        expect(lat).toBeLessThanOrEqual(72);
        expect(lng).toBeGreaterThanOrEqual(-180);
        expect(lng).toBeLessThanOrEqual(180);
      }
    }
  });

  it('runs 20,000 random lookups in under 1500 ms', () => {
    // Deterministic PRNG so timing is reproducible.
    let seed = 0x12345678;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const points = Array.from({ length: 20_000 }, () => ({
      lat: 15 + nextRand() * (72 - 15),
      lng: -180 + nextRand() * (-60 - -180),
    }));

    // Warm up ring cache first or include it; even including it should be very fast.
    const start = performance.now();
    let insideCount = 0;
    for (const pt of points) {
      if (isInUnitedStates(pt)) insideCount++;
    }
    const elapsedMs = performance.now() - start;

    expect(insideCount).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(1500);
  });

  it.skip('optional tricky border points (Point Roberts WA, Sault Ste. Marie MI/ON)', () => {
    expect(isInUnitedStates({ lat: 48.9854, lng: -123.0679 })).toBe(true);
    expect(isInUnitedStates({ lat: 46.4953, lng: -84.3453 })).toBe(true);
    expect(isInUnitedStates({ lat: 46.5219, lng: -84.3461 })).toBe(false);
  });
});

describe('isInUnitedStates input strictness', () => {
  it('rejects non-numeric coordinates instead of coercing them to 0', () => {
    for (const bad of [null, '', false, '37.4', undefined]) {
      expect(isInUnitedStates({ lat: bad, lng: -100 } as unknown as LatLng)).toBe(false);
      expect(isInUnitedStates({ lat: 40, lng: bad } as unknown as LatLng)).toBe(false);
    }
    expect(isInUnitedStates(undefined as unknown as LatLng)).toBe(false);
  });
});
