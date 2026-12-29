/**
 * Road-naming and route-geometry helpers for spirited-drive discovery (moved out of server/lib/driveDiscovery.ts).
 */
import { haversineM, inBounds } from '../../src/shared/geo';
import { isInUnitedStates } from '../../src/shared/usBoundary';
import type { GeoBounds, LatLng, RouteCandidate, SpiritedDrive } from '../../src/shared/types';
import { labelFromShares, overlapFraction, roadShares, type RoadStretch } from './routingShared';

/** Out-and-back: the return half retraces this much of the outbound half. */
const OUT_AND_BACK_OVERLAP = 0.6;
/** A drawn-box drive may poke this far (share of the box size) outside it. */
const BOX_PAD = 0.1;

/** First named road near the start of the loop (used to label remote loop starts). */
export function startRoadOf(stretches: readonly RoadStretch[]): string | undefined {
  for (const s of stretches) {
    const name = s.name?.trim();
    if (name && s.startDistanceM <= 500) return name;
  }
  for (const s of stretches) {
    const name = s.name?.trim();
    if (name && s.startDistanceM <= 1_500) return name;
  }
  return undefined;
}

/** "Via Skyline Blvd & CA-84" -> "Skyline Blvd & CA-84 loop". */
export function driveName(
  loop: { candidate: RouteCandidate; stretches: RoadStretch[] },
  shape: SpiritedDrive['shape'],
  heading: string,
): string {
  const via = labelFromShares(roadShares(loop.stretches, loop.candidate.points), loop.candidate.lengthM, '').replace(/^Via /, '');
  const suffix = shape === 'loop' ? 'loop' : 'out-and-back';
  return via ? `${via} ${suffix}` : `${heading} ${suffix}`;
}

const COMPASS = ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest'];
export const compassName = (deg: number) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];

export function farthestBearing(center: LatLng, points: readonly LatLng[]): number {
  let best = points[0];
  let bestD = -1;
  for (let i = 0; i < points.length; i += 10) {
    const d = haversineM(center, points[i]);
    if (d > bestD) {
      bestD = d;
      best = points[i];
    }
  }
  const dLat = best.lat - center.lat;
  const dLng = (best.lng - center.lng) * Math.cos((center.lat * Math.PI) / 180);
  return ((Math.atan2(dLng, dLat) * 180) / Math.PI + 360) % 360;
}

export function shapeOf(c: RouteCandidate): SpiritedDrive['shape'] {
  const half = c.lengthM / 2;
  const out = c.points.filter((p) => p.distanceM <= half);
  const back = c.points.filter((p) => p.distanceM >= half);
  if (out.length < 2 || back.length < 2) return 'loop';
  return overlapFraction(out, back, 60) >= OUT_AND_BACK_OVERLAP ? 'out-and-back' : 'loop';
}

export function maxDistanceFrom(center: LatLng, points: readonly LatLng[]): number {
  let m = 0;
  for (let i = 0; i < points.length; i += 10) m = Math.max(m, haversineM(center, points[i]));
  return m;
}

/** Leaves the US for more than ~2 km anywhere (OSRM can't be told to avoid border crossings). */
export function leavesUs(c: RouteCandidate): boolean {
  let next = 0;
  let outsideSince: number | undefined;
  for (const p of c.points) {
    if (p.distanceM < next) continue;
    next = p.distanceM + 500;
    if (isInUnitedStates(p)) outsideSince = undefined;
    else {
      outsideSince ??= p.distanceM;
      if (p.distanceM - outsideSince >= 2_000) return true;
    }
  }
  return false;
}

/** Share of the route (by sampled length) more than BOX_PAD outside the drawn box. */
export function outsideBoxShare(c: RouteCandidate, b: GeoBounds): number {
  const len = c.points.at(-1)?.distanceM ?? 0;
  if (len <= 0) return 0;
  let outside = 0;
  for (let i = 1; i < c.points.length; i++) {
    if (!inBounds(c.points[i], b, BOX_PAD)) outside += c.points[i].distanceM - c.points[i - 1].distanceM;
  }
  return outside / len;
}

/** Two loops on the same roads in a different order get "(2)" etc. so the cards are distinguishable. */
export function uniquifyNames(drives: SpiritedDrive[]): void {
  const used = new Set<string>();
  for (const d of drives) {
    let name = d.name;
    for (let n = 2; used.has(name); n++) name = `${d.name} (${n})`;
    used.add(name);
    if (name !== d.name) {
      d.name = name;
      d.route.label = name;
    }
  }
}
