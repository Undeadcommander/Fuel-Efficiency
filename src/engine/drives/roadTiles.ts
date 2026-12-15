/**
 * Pure road-tile helpers for Spirited drives V2 (browser + tests):
 * - picks the best spatially distinct curvy stretches in a search area as loop seeds for discovery;
 * - finds scenic stops (viewpoints, waterfalls, parks, picnic spots) near a routed drive.
 */
import { MAX_DRIVE_SEEDS } from '../../shared/api';
import { haversineM } from '../../shared/geo';
import {
  inSearchArea,
  type CurvyStretch,
  type RoadTile,
  type ScenicKind,
  type ScenicPoint,
} from '../../shared/roadTiles';
import type { DriveArea, DriveSeed, LatLng, RoutePoint } from '../../shared/types';

/** A scenic stop near a drive, with how far off the route it sits and where along the drive. */
export interface NearbyScenicStop extends ScenicPoint {
  distanceFromRouteM: number;
  atDistanceM: number;
}

const SCENIC_PRIORITY: Record<ScenicKind, number> = {
  viewpoint: 0,
  waterfall: 1,
  park: 2,
  picnic: 3,
};

/** Stretches shorter than this chord inside the search area are skipped as seeds. */
const MIN_SEED_CHORD_M = 600;
/** Minimum distance between two scenic stops to list them both (avoids duplicate viewpoints at one pull-off). */
const MIN_SCENIC_SEPARATION_M = 250;

function stretchMidpoint(pts: readonly LatLng[]): LatLng {
  return pts[Math.floor(pts.length / 2)];
}

/** Downsamples a stretch's in-area points to 2–3 ordered waypoints for discovery. */
function seedPointsFor(stretch: CurvyStretch, area: DriveArea): LatLng[] | undefined {
  const inside = stretch.points.filter((p) => inSearchArea(p, area, 0.98));
  if (inside.length < 2) return undefined;
  const first = inside[0];
  const last = inside[inside.length - 1];
  if (haversineM(first, last) < MIN_SEED_CHORD_M) return undefined;
  if (inside.length >= 3 && stretch.lengthM >= 5_000) {
    return [first, inside[Math.floor(inside.length / 2)], last];
  }
  return [first, last];
}

/**
 * Picks up to `maxSeeds` (default MAX_DRIVE_SEEDS) curvy stretches inside `area`, preferring paved backroads
 * with high curvature that are spatially distinct from one another so discovery builds varied loops.
 */
export function pickSeedsFromTiles(
  tiles: readonly RoadTile[],
  area: DriveArea,
  opts: { avoidUnpaved?: boolean; maxSeeds?: number } = {},
): DriveSeed[] {
  const avoidUnpaved = opts.avoidUnpaved !== false;
  const maxSeeds = Math.max(0, Math.min(MAX_DRIVE_SEEDS, opts.maxSeeds ?? MAX_DRIVE_SEEDS));
  if (!tiles.length || maxSeeds === 0) return [];

  interface ScoredStretch {
    stretch: CurvyStretch;
    points: LatLng[];
    mid: LatLng;
    score: number;
    normName: string;
  }

  const candidates: ScoredStretch[] = [];
  for (const tile of tiles) {
    for (const s of tile.stretches) {
      if (avoidUnpaved && s.unpaved) continue;
      if (s.points.length < 2 || s.curvature <= 0) continue;
      const points = seedPointsFor(s, area);
      if (!points) continue;
      // Slightly prefer secondary/tertiary/unclassified backroads over divided trunks of equal curvature.
      const clsFactor = s.cls === 'k' ? 0.85 : 1;
      candidates.push({
        stretch: s,
        points,
        mid: stretchMidpoint(points),
        score: s.curvature * clsFactor,
        normName: s.name.trim().toLowerCase(),
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score || b.stretch.lengthM - a.stretch.lengthM);

  const minSepM = Math.max(2_500, Math.min(10_000, area.radiusM * 0.2));
  const picked: ScoredStretch[] = [];
  const usedNames = new Set<string>();

  // Pass 1: distinct road names and well-separated midpoints.
  for (const c of candidates) {
    if (picked.length >= maxSeeds) break;
    if (c.normName && usedNames.has(c.normName)) continue;
    if (picked.some((p) => haversineM(p.mid, c.mid) < minSepM)) continue;
    picked.push(c);
    if (c.normName) usedNames.add(c.normName);
  }
  // Pass 2: if fewer than maxSeeds found, relax distinct-name rule while keeping spatial separation.
  for (const c of candidates) {
    if (picked.length >= maxSeeds) break;
    if (picked.includes(c)) continue;
    if (picked.some((p) => haversineM(p.mid, c.mid) < minSepM * 0.6)) continue;
    picked.push(c);
  }

  return picked.map((c) => ({
    points: c.points,
    ...(c.stretch.name ? { name: c.stretch.name } : {}),
  }));
}

/** Closest distance from point `p` to segment `a->b` (flat-earth local approximation, accurate to <0.5% over short segments). */
function pointToSegmentDist(p: LatLng, a: RoutePoint, b: RoutePoint): { distM: number; atDistanceM: number } {
  const mLat = 111_320;
  const mLng = 111_320 * Math.max(0.05, Math.cos((p.lat * Math.PI) / 180));
  const ax = (a.lng - p.lng) * mLng;
  const ay = (a.lat - p.lat) * mLat;
  const bx = (b.lng - p.lng) * mLng;
  const by = (b.lat - p.lat) * mLat;
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq)) : 0;
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return {
    distM: Math.hypot(cx, cy),
    atDistanceM: a.distanceM + t * (b.distanceM - a.distanceM),
  };
}

/**
 * Finds scenic stops (viewpoints, waterfalls, parks, picnic sites) near a drive's path.
 * Returns at most `maxStops` stops sorted along the drive (`atDistanceM`), prioritizing viewpoints/waterfalls and
 * named stops while deduplicating clustered markers.
 */
export function findNearbyScenicStops(
  route: readonly RoutePoint[],
  tiles: readonly RoadTile[],
  opts: { maxDistanceM?: number; maxStops?: number } = {},
): NearbyScenicStop[] {
  const maxDistanceM = opts.maxDistanceM ?? 500;
  const maxStops = opts.maxStops ?? 4;
  if (route.length < 2 || !tiles.length || maxStops <= 0) return [];

  let south = Infinity;
  let north = -Infinity;
  let west = Infinity;
  let east = -Infinity;
  for (const pt of route) {
    if (pt.lat < south) south = pt.lat;
    if (pt.lat > north) north = pt.lat;
    if (pt.lng < west) west = pt.lng;
    if (pt.lng > east) east = pt.lng;
  }
  const midLat = (south + north) / 2;
  const padLat = maxDistanceM / 111_320;
  const padLng = maxDistanceM / (111_320 * Math.max(0.05, Math.cos((midLat * Math.PI) / 180)));

  const near: NearbyScenicStop[] = [];
  for (const tile of tiles) {
    for (const sp of tile.scenic) {
      if (sp.lat < south - padLat || sp.lat > north + padLat || sp.lng < west - padLng || sp.lng > east + padLng) continue;
      let bestDist = Infinity;
      let bestAt = 0;
      for (let i = 1; i < route.length; i++) {
        const hit = pointToSegmentDist(sp, route[i - 1], route[i]);
        if (hit.distM < bestDist) {
          bestDist = hit.distM;
          bestAt = hit.atDistanceM;
        }
      }
      if (bestDist <= maxDistanceM) {
        near.push({ ...sp, distanceFromRouteM: Math.round(bestDist), atDistanceM: Math.round(bestAt) });
      }
    }
  }
  if (!near.length) return [];

  near.sort(
    (a, b) =>
      SCENIC_PRIORITY[a.kind] - SCENIC_PRIORITY[b.kind] ||
      Number(!a.name) - Number(!b.name) ||
      a.distanceFromRouteM - b.distanceFromRouteM,
  );

  const kept: NearbyScenicStop[] = [];
  for (const stop of near) {
    if (kept.length >= maxStops) break;
    const norm = stop.name.trim().toLowerCase();
    const dup = kept.some(
      (k) =>
        (norm && norm === k.name.trim().toLowerCase()) ||
        haversineM(k, stop) < MIN_SCENIC_SEPARATION_M,
    );
    if (!dup) kept.push(stop);
  }
  kept.sort((a, b) => a.atDistanceM - b.atDistanceM);
  return kept;
}
