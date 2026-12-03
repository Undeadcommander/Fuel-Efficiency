/**
 * WORKSTREAM B (map, routing & traffic) owns this file.
 * STUB: coarse bounding boxes. Replace with a bundled US boundary polygon
 * (50 states + DC; territories optional) and point-in-polygon.
 */
import type { LatLng } from './types';

const BOXES: Array<[minLat: number, minLng: number, maxLat: number, maxLng: number]> = [
  [24.4, -125.0, 49.4, -66.9], // contiguous US (overlaps Canada/Mexico edges)
  [51.2, -179.9, 71.5, -129.9], // Alaska
  [18.9, -160.3, 22.3, -154.8], // Hawaii
];

export function isInUnitedStates(p: LatLng): boolean {
  return BOXES.some(([a, b, c, d]) => p.lat >= a && p.lat <= c && p.lng >= b && p.lng <= d);
}
