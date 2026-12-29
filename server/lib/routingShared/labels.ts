/**
 * Road name shortening, highway reference normalization, signed cardinal
 * directions, and unique route labels.
 */
import { pointAtDistance } from '../../../src/shared/geo';
import type { RoutePoint } from '../../../src/shared/types';

/** A stretch of the route driven on one named/numbered road. */
export interface RoadStretch {
  name?: string;
  /** Road number(s), e.g. "I-280" or "US 101;CA 82". */
  ref?: string;
  startDistanceM: number;
  endDistanceM: number;
  /** Side streets passed along this stretch (OSRM step intersections after the maneuver point). */
  crossings?: number;
  /** Typical OSRM speed (m/s) before the limit estimate: keeps the residential (~25 km/h) vs faster-road difference. */
  rawSpeedMs?: number;
}

const SUFFIXES: Array<[RegExp, string]> = [
  [/\bBoulevard\b/g, 'Blvd'],
  [/\bAvenue\b/g, 'Ave'],
  [/\bStreet\b/g, 'St'],
  [/\bRoad\b/g, 'Rd'],
  [/\bDrive\b/g, 'Dr'],
  [/\bParkway\b/g, 'Pkwy'],
  [/\bHighway\b/g, 'Hwy'],
  [/\bFreeway\b/g, 'Fwy'],
  [/\bExpressway\b/g, 'Expy'],
  [/\bLane\b/g, 'Ln'],
  [/\bNorth\b/g, 'N'],
  [/\bSouth\b/g, 'S'],
  [/\bEast\b/g, 'E'],
  [/\bWest\b/g, 'W'],
];

export function shortRoadName(name: string): string {
  let s = name.trim();
  for (const [re, rep] of SUFFIXES) s = s.replace(re, rep);
  return s;
}

/** "I 280" / "I-280" / "Interstate 280" -> "I-280"; "US 101" -> "US-101"; "CA 92" -> "CA-92"; "SR 9" -> "SR-9". */
export function normalizeRef(ref: string): string | undefined {
  const first = ref.split(/[;,/]/)[0]?.trim();
  if (!first) return undefined;
  const m = first.match(/^(Interstate|I|US|U\.S\.|[A-Z]{2}|SR|CR|Hwy|Route)[\s-]*(\d+[A-Z]?)(?:\s*(Business|Bus|Alt|Spur|Bypass))?/i);
  if (!m) return first.length <= 12 ? first : undefined;
  let prefix = m[1].toUpperCase().replace(/\./g, '');
  if (prefix === 'INTERSTATE') prefix = 'I';
  if (prefix === 'HWY' || prefix === 'ROUTE') prefix = 'SR';
  return `${prefix}-${m[2].toUpperCase()}${m[3] ? ` ${m[3][0].toUpperCase()}${m[3].slice(1).toLowerCase()}` : ''}`;
}

/**
 * Signed direction for a numbered road. Primary Interstates/US routes (1-2
 * digits) and state routes follow the parity rule (odd = N/S, even = E/W);
 * 3-digit Interstate/US spurs are signed by their own orientation, so use the
 * dominant axis of travel (N/S favored, as most diagonal spurs like US-101 or I-405 are signed).
 */
export function cardinal(ref: string | undefined, dLat: number, dLngScaled: number): string {
  const ns = dLat >= 0 ? 'N' : 'S';
  const ew = dLngScaled >= 0 ? 'E' : 'W';
  const m = ref?.match(/^([A-Z]+)-(\d+)/);
  if (m) {
    const n = Number(m[2]);
    const spur = (m[1] === 'I' || m[1] === 'US') && m[2].length >= 3;
    if (!spur) return n % 2 === 1 ? ns : ew;
  }
  return Math.abs(dLat) * 1.6 >= Math.abs(dLngScaled) ? ns : ew;
}

interface RoadShare {
  key: string;
  display: string;
  lengthM: number;
}

/** Total distance per road, longest first, with a cardinal direction for numbered highways. */
export function roadShares(stretches: readonly RoadStretch[], points: readonly RoutePoint[]): RoadShare[] {
  const acc = new Map<string, { display: string; lengthM: number; dLat: number; dLng: number; numbered: boolean }>();
  for (const s of stretches) {
    const len = s.endDistanceM - s.startDistanceM;
    if (!(len > 0)) continue;
    const ref = s.ref ? normalizeRef(s.ref) : undefined;
    const name = s.name?.trim() ? shortRoadName(s.name) : undefined;
    const display = ref ?? name;
    if (!display) continue;
    const key = display.toLowerCase();
    const a = points.length ? pointAtDistance(points as RoutePoint[], s.startDistanceM) : undefined;
    const b = points.length ? pointAtDistance(points as RoutePoint[], s.endDistanceM) : undefined;
    const cur = acc.get(key) ?? { display, lengthM: 0, dLat: 0, dLng: 0, numbered: Boolean(ref && /\d/.test(ref)) };
    cur.lengthM += len;
    if (a && b) {
      cur.dLat += b.lat - a.lat;
      cur.dLng += (b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180);
    }
    acc.set(key, cur);
  }
  return [...acc.entries()]
    .map(([key, v]) => ({
      key,
      lengthM: v.lengthM,
      display: v.numbered ? `${v.display} ${cardinal(v.display, v.dLat, v.dLng)}` : v.display,
    }))
    .sort((x, y) => y.lengthM - x.lengthM);
}

/** "Via I-280 N" or "Via I-280 N & CA-92 W" from the roads that carry most of the distance. */
export function labelFromShares(shares: readonly RoadShare[], totalM: number, fallback: string): string {
  const [first, second] = shares;
  if (!first || totalM <= 0) return fallback;
  if (first.lengthM / totalM < 0.55 && second && second.lengthM / totalM >= 0.12) return `Via ${first.display} & ${second.display}`;
  return `Via ${first.display}`;
}

/**
 * Makes labels unique within one response: duplicates get the road that best
 * distinguishes them ("Via I-280 N & Page Mill Rd"), then an ordinal.
 */
export function uniquifyLabels(items: Array<{ label: string; shares: RoadShare[] }>): string[] {
  const labels = items.map((i) => i.label);
  const groups = new Map<string, number[]>();
  labels.forEach((l, i) => groups.set(l, [...(groups.get(l) ?? []), i]));
  for (const idxs of groups.values()) {
    if (idxs.length < 2) continue;
    for (const i of idxs) {
      const others = idxs.filter((j) => j !== i);
      let best: RoadShare | undefined;
      let bestGain = 0;
      for (const s of items[i].shares) {
        if (labels[i].includes(s.display)) continue;
        const otherMax = Math.max(0, ...others.map((j) => items[j].shares.find((o) => o.key === s.key)?.lengthM ?? 0));
        const gain = s.lengthM - otherMax;
        if (gain > bestGain) {
          bestGain = gain;
          best = s;
        }
      }
      if (best && bestGain > 300) labels[i] = `${labels[i]} & ${best.display}`;
    }
  }
  const seen = new Map<string, number>();
  return labels.map((l) => {
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return n === 1 ? l : `${l} (${n})`;
  });
}
