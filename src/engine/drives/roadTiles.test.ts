import { describe, expect, it } from 'vitest';
import { destination, withCumulativeDistance } from '../../shared/geo';
import type { CurvyStretch, RoadTile, ScenicPoint } from '../../shared/roadTiles';
import type { DriveArea, LatLng } from '../../shared/types';
import { findNearbyScenicStops, pickSeedsFromTiles } from './roadTiles';

const CENTER: LatLng = { lat: 37.23, lng: -121.97 };
const AREA: DriveArea = { ...CENTER, radiusM: 25_000 };

function makeStretch(
  name: string,
  bearing: number,
  distM: number,
  curvature: number,
  extra: Partial<CurvyStretch> = {},
): CurvyStretch {
  const start = destination(CENTER, bearing, distM);
  const pts = Array.from({ length: 7 }, (_, i) => destination(start, (bearing + 90) % 360, i * 1_000));
  return {
    name,
    cls: 's',
    curvature,
    lengthM: 6_000,
    tightPct: 40,
    unpaved: false,
    points: pts,
    ...extra,
  };
}

describe('pickSeedsFromTiles', () => {
  it('picks the curviest spatially distinct paved stretches inside the area', () => {
    const tile: RoadTile = {
      stretches: [
        makeStretch('Skyline Blvd', 10, 6_000, 1800),
        makeStretch('Skyline Blvd', 15, 7_000, 1700), // duplicate road name nearby
        makeStretch('Dirty Track', 90, 8_000, 2500, { unpaved: true }),
        makeStretch('Bear Creek Rd', 180, 7_000, 1400),
        makeStretch('Far Away Rd', 270, 40_000, 3000), // outside radius
        makeStretch('Short Bit', 270, 5_000, 900, { lengthM: 3_000 }),
      ],
      scenic: [],
    };
    const seeds = pickSeedsFromTiles([tile], AREA, { avoidUnpaved: true });
    expect(seeds.map((s) => s.name)).toEqual(['Skyline Blvd', 'Bear Creek Rd', 'Short Bit']);
    // Long stretches (>= 5 km) get 3 waypoints; shorter stretches get 2.
    expect(seeds[0].points).toHaveLength(3);
    expect(seeds[2].points).toHaveLength(2);
  });

  it('includes unpaved stretches when avoidUnpaved is false', () => {
    const tile: RoadTile = {
      stretches: [
        makeStretch('Dirty Track', 90, 8_000, 2500, { unpaved: true }),
        makeStretch('Bear Creek Rd', 180, 7_000, 1400),
      ],
      scenic: [],
    };
    const seeds = pickSeedsFromTiles([tile], AREA, { avoidUnpaved: false });
    expect(seeds[0].name).toBe('Dirty Track');
  });

  it('caps the number of seeds at MAX_DRIVE_SEEDS', () => {
    const tile: RoadTile = {
      stretches: [0, 60, 120, 180, 240, 300].map((b, i) => makeStretch(`Road ${i}`, b, 10_000, 1000 + i * 100)),
      scenic: [],
    };
    expect(pickSeedsFromTiles([tile], AREA)).toHaveLength(4);
  });
});

describe('findNearbyScenicStops', () => {
  const route = withCumulativeDistance(
    Array.from({ length: 11 }, (_, i) => destination(CENTER, 0, i * 1_000)),
  );

  it('finds stops near the route, prioritizes viewpoints/waterfalls, deduplicates clusters and sorts along route', () => {
    const sp = (kind: ScenicPoint['kind'], name: string, alongM: number, offM: number): ScenicPoint => ({
      kind,
      name,
      ...destination(destination(CENTER, 0, alongM), 90, offM),
    });
    const tile: RoadTile = {
      stretches: [],
      scenic: [
        sp('picnic', 'Pine Picnic', 1_000, 100),
        sp('viewpoint', 'Ridge Overlook', 8_000, 120),
        sp('viewpoint', 'Ridge Overlook East', 8_050, 180), // within 250 m of Ridge Overlook -> deduplicated
        sp('waterfall', 'Moss Falls', 4_000, 200),
        sp('park', 'Redwood State Park', 6_000, 300),
        sp('viewpoint', 'Distant Peak', 5_000, 2_000), // > 500 m off route -> ignored
      ],
    };
    const stops = findNearbyScenicStops(route, [tile], { maxStops: 3 });
    // Top 3 by priority are Ridge Overlook (viewpoint), Moss Falls (waterfall), Redwood State Park (park),
    // sorted along the drive (4 km -> 6 km -> 8 km).
    expect(stops.map((s) => s.name)).toEqual(['Moss Falls', 'Redwood State Park', 'Ridge Overlook']);
    expect(stops[0].atDistanceM).toBeCloseTo(4_000, -2);
    expect(stops[0].distanceFromRouteM).toBeLessThan(250);
  });

  it('returns an empty list when no tiles or no nearby stops exist', () => {
    expect(findNearbyScenicStops(route, [])).toEqual([]);
  });
});
