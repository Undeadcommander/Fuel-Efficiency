import { describe, expect, it } from 'vitest';
import {
  compactDriveDiscoveryResponse,
  compactRouteResponse,
  decodeCompactPoints,
  encodeCompactPoints,
  expandDriveDiscoveryResponse,
  expandRouteResponse,
} from './compactRoute';
import { SAMPLE_ECO_ROUTE } from './fixtures/routes';
import type { DriveDiscoveryResponse, RoutePoint, RouteResponse } from './types';

describe('compactRoute', () => {
  it('round-trips coordinates, cumulative distance, and positive/negative/missing elevations', () => {
    const pts: RoutePoint[] = [
      { lat: 36.246812, lng: -116.817456, distanceM: 0, elevationM: -85.5 }, // Badwater Basin
      { lat: 36.251004, lng: -116.812345, distanceM: 650, elevationM: 12.3 },
      { lat: 36.255555, lng: -116.809012, distanceM: 1200 }, // missing interior elevation
      { lat: 36.261234, lng: -116.801234, distanceM: 2100, elevationM: 1420.7 },
    ];
    const encoded = encodeCompactPoints(pts);
    expect(encoded.p6.length).toBeGreaterThan(0);
    expect(encoded.e10).toBeDefined();

    const decoded = decodeCompactPoints(encoded);
    expect(decoded).toHaveLength(pts.length);
    for (let i = 0; i < pts.length; i++) {
      expect(decoded[i].lat).toBeCloseTo(pts[i].lat, 5);
      expect(decoded[i].lng).toBeCloseTo(pts[i].lng, 5);
      if (pts[i].elevationM === undefined) expect(decoded[i].elevationM).toBeUndefined();
      else expect(decoded[i].elevationM).toBeCloseTo(pts[i].elevationM!, 1);
    }
    expect(decoded[0].distanceM).toBe(0);
    expect(decoded[3].distanceM).toBeGreaterThan(decoded[1].distanceM);
  });

  it('omits e10 when no elevation is present', () => {
    const pts: RoutePoint[] = [
      { lat: 37.45, lng: -122.4, distanceM: 0 },
      { lat: 37.46, lng: -122.39, distanceM: 1400 },
    ];
    const encoded = encodeCompactPoints(pts);
    expect(encoded.e10).toBeUndefined();
    const decoded = decodeCompactPoints(encoded);
    expect(decoded).toHaveLength(2);
    expect(decoded[0].elevationM).toBeUndefined();
    expect(decoded[1].elevationM).toBeUndefined();
  });

  it('compacts and expands RouteResponse and DriveDiscoveryResponse while dramatically shrinking JSON', () => {
    const resp: RouteResponse = {
      candidates: [SAMPLE_ECO_ROUTE],
      fetchedAt: '2026-12-07T12:00:00.000Z',
      trafficSource: 'tomtom-live',
      warnings: [],
    };
    const rawJson = JSON.stringify(resp);
    const wire = compactRouteResponse(resp);
    const compactJson = JSON.stringify(wire);
    expect(compactJson.length).toBeLessThan(rawJson.length * 0.45);
    expect(wire.candidates[0].points).toBeUndefined();
    expect(wire.candidates[0].compactPoints).toBeDefined();

    const expanded = expandRouteResponse(wire);
    expect(expanded.candidates[0].points).toHaveLength(SAMPLE_ECO_ROUTE.points.length);
    expect(expanded.candidates[0].points[0].lat).toBeCloseTo(SAMPLE_ECO_ROUTE.points[0].lat, 5);
    expect(expanded.candidates[0].points.at(-1)!.distanceM).toBeCloseTo(SAMPLE_ECO_ROUTE.points.at(-1)!.distanceM, -1);

    const driveResp: DriveDiscoveryResponse = {
      drives: [
        {
          id: 'd1',
          name: 'Test loop',
          shape: 'loop',
          route: SAMPLE_ECO_ROUTE,
          character: {
            curvatureDegPerKm: 50,
            cornersPerKm: 1.5,
            tightCornerShare: 0.3,
            sweeperShare: 0.5,
            elevationGainM: 100,
            elevationRangeM: 80,
            maxGradePct: 5,
            elevationKnown: true,
            motorwayShare: 0,
            urbanShare: 0.1,
            ruralShare: 0.9,
            unpavedShare: 0,
            flowBandShare: 0.8,
            stopsPer10Km: 0.5,
            funScore: 70,
          },
          highlights: [],
        },
      ],
      area: { lat: 37.45, lng: -122.4, radiusM: 15_000 },
      dataSource: 'tomtom',
      fetchedAt: '2026-12-07T12:00:00.000Z',
      warnings: [],
    };
    const expandedDrives = expandDriveDiscoveryResponse(compactDriveDiscoveryResponse(driveResp));
    expect(expandedDrives.drives[0].route.points).toHaveLength(SAMPLE_ECO_ROUTE.points.length);
  });
});
