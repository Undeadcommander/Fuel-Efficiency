/**
 * Driven-road overlap (Spirited drives V2, Phase 4): builds a coarse ~50 m spatial grid hash of roads the driver
 * has already driven, and measures what percentage of a candidate drive repeats those roads.
 *
 * Pure browser-side math (no network calls, no added latency).
 */
import type { MyDrive } from '../../shared/api';
import { haversineM } from '../../shared/geo';
import type { LatLng } from '../../shared/types';

/** Drives with at least this % of already-driven roads are hidden when "Hide mostly-driven drives" is on. */
export const MOSTLY_DRIVEN_THRESHOLD_PCT = 60;

/** Grid cell edge (~40 m; with a 1-cell lookup margin, matches roads within ~40-60 m without boundary misses). */
const CELL_M = 40;
const DEG_LAT = CELL_M / 111_320;
/** Interpolation step along segments so thinned saved paths (~200 pts) leave no gaps between vertices. */
const SAMPLE_STEP_M = 30;
/** Safety cap on samples per single segment (guards against bogus huge jumps). */
const MAX_STEPS_PER_SEGMENT = 500;

/** Offset + stride for packing (row, col) into one safe integer (|row| < 250k, |col| < 500k). */
const COL_BIAS = 1 << 23; // 8,388,608
const ROW_STRIDE = 1 << 24; // 16,777,216

export interface DrivenRoadIndex {
  readonly cells: ReadonlySet<number>;
  readonly drivenDrives: number;
}

function cellCoords(lat: number, lng: number, dr = 0): [number, number] {
  const row = Math.floor(lat / DEG_LAT) + dr;
  const rowCos = Math.max(0.1, Math.cos(((row + 0.5) * DEG_LAT * Math.PI) / 180));
  const col = Math.floor((lng * rowCos) / DEG_LAT);
  return [row, col];
}

const cellKey = (row: number, col: number): number => row * ROW_STRIDE + (col + COL_BIAS);

function addSegment(cells: Set<number>, a: LatLng, b: LatLng): void {
  const dist = haversineM(a, b);
  const steps = Math.min(MAX_STEPS_PER_SEGMENT, Math.max(1, Math.ceil(dist / SAMPLE_STEP_M)));
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const [r, c] = cellCoords(a.lat + (b.lat - a.lat) * t, a.lng + (b.lng - a.lng) * t);
    cells.add(cellKey(r, c));
  }
}

/** Builds a coarse spatial index of every road covered by drives marked driven (`drivenCount > 0`). */
export function buildDrivenRoadIndex(myDrives: readonly MyDrive[]): DrivenRoadIndex {
  const cells = new Set<number>();
  let drivenDrives = 0;
  for (const d of myDrives) {
    if (d.drivenCount <= 0) continue;
    const pts = d.drive.route.points;
    if (pts.length < 2) continue;
    drivenDrives++;
    for (let i = 1; i < pts.length; i++) addSegment(cells, pts[i - 1], pts[i]);
  }
  return { cells, drivenDrives };
}

function isNearDriven(cells: ReadonlySet<number>, lat: number, lng: number): boolean {
  for (let dr = -1; dr <= 1; dr++) {
    const [r, c] = cellCoords(lat, lng, dr);
    if (cells.has(cellKey(r, c)) || cells.has(cellKey(r, c - 1)) || cells.has(cellKey(r, c + 1))) {
      return true;
    }
  }
  return false;
}

/**
 * Percentage (0–100, rounded integer) of `points`' distance that overlaps roads in `index`.
 * Returns 0 when the driver has no driven roads yet or the route has fewer than 2 points.
 */
export function drivenOverlapPct(points: readonly LatLng[], index: DrivenRoadIndex): number {
  if (index.cells.size === 0 || points.length < 2) return 0;
  let totalM = 0;
  let matchedM = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dist = haversineM(a, b);
    if (dist <= 0) continue;
    const steps = Math.min(MAX_STEPS_PER_SEGMENT, Math.max(1, Math.ceil(dist / SAMPLE_STEP_M)));
    const pieceM = dist / steps;
    for (let s = 0; s < steps; s++) {
      const t = (s + 0.5) / steps;
      const lat = a.lat + (b.lat - a.lat) * t;
      const lng = a.lng + (b.lng - a.lng) * t;
      if (isNearDriven(index.cells, lat, lng)) matchedM += pieceM;
    }
    totalM += dist;
  }
  if (totalM <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((matchedM / totalM) * 100)));
}
