import { describe, expect, it } from 'vitest';
import { DRIVE_RADIUS_LIMITS_M } from './api';
import { boxAreaStart, boundsCenter, boundsFromCorners, boundsHalfDiagonalM, driveAreaFromBounds, inBounds, isValidBounds } from './geo';

const box = { south: 37.0, west: -122.2, north: 37.3, east: -121.8 };

describe('lat/lng boxes', () => {
  it('builds a box from corners in any order', () => {
    expect(boundsFromCorners({ lat: 37.3, lng: -121.8 }, { lat: 37.0, lng: -122.2 })).toEqual(box);
  });

  it('validates boxes', () => {
    expect(isValidBounds(box)).toBe(true);
    expect(isValidBounds({ ...box, north: 36 })).toBe(false);
    expect(isValidBounds({ ...box, east: Number.NaN })).toBe(false);
    expect(isValidBounds(null)).toBe(false);
  });

  it('pads containment', () => {
    expect(inBounds({ lat: 37.31, lng: -122 }, box)).toBe(false);
    expect(inBounds({ lat: 37.31, lng: -122 }, box, 0.1)).toBe(true);
  });

  it('keeps an in-range box and reports its center and half-diagonal', () => {
    const a = driveAreaFromBounds(box, DRIVE_RADIUS_LIMITS_M, 'Drawn area');
    expect(a.lat).toBeCloseTo(boundsCenter(box).lat, 6);
    expect(a.radiusM).toBeCloseTo(boundsHalfDiagonalM(box), -2);
    expect(a.bounds!.north).toBeCloseTo(box.north, 3);
    expect(a.label).toBe('Drawn area');
  });

  it('grows a tiny box and shrinks a huge one to the radius limits', () => {
    const tiny = driveAreaFromBounds({ south: 37, west: -122, north: 37.01, east: -121.99 }, DRIVE_RADIUS_LIMITS_M);
    expect(tiny.radiusM).toBe(DRIVE_RADIUS_LIMITS_M.min);
    expect(boundsHalfDiagonalM(tiny.bounds!)).toBeCloseTo(DRIVE_RADIUS_LIMITS_M.min, -2);
    const huge = driveAreaFromBounds({ south: 30, west: -110, north: 40, east: -100 }, DRIVE_RADIUS_LIMITS_M);
    expect(huge.radiusM).toBe(DRIVE_RADIUS_LIMITS_M.max);
    expect(boundsHalfDiagonalM(huge.bounds!)).toBeCloseTo(DRIVE_RADIUS_LIMITS_M.max, -3);
  });

  it('widens a sliver so loops have room', () => {
    const a = driveAreaFromBounds({ south: 37, west: -122.001, north: 37.3, east: -122 }, DRIVE_RADIUS_LIMITS_M);
    const b = a.bounds!;
    const w = (b.east - b.west) * Math.cos((37.15 * Math.PI) / 180);
    const h = b.north - b.south;
    expect(w / h).toBeGreaterThanOrEqual(0.249);
  });
});

describe('boxAreaStart', () => {
  const area = driveAreaFromBounds({ south: 37, west: -122.2, north: 37.3, east: -121.8 }, DRIVE_RADIUS_LIMITS_M);
  it('starts at the center when it is usable', () => {
    expect(boxAreaStart(area, () => true)).toBe(area);
  });
  it('starts at the usable grid point nearest the center', () => {
    const east = (p: { lng: number }) => p.lng > -121.9;
    const s = boxAreaStart(area, east)!;
    expect(east(s)).toBe(true);
    expect(s.lat).toBeCloseTo(area.lat, 6);
    expect(s.bounds).toEqual(area.bounds);
  });
  it('gives up when no part of the box is usable', () => {
    expect(boxAreaStart(area, () => false)).toBeUndefined();
  });
});
