/** Splits a planned drive into a few named stretches ("Out of Los Gatos", "Climb to 1,790 ft") for the cue list. */
import type { Maneuver, SpeedProfilePoint } from '../../shared/types';
import { formatMiles, metersToFeet, msToMph } from '../../shared/units';

export interface Leg {
  id: string;
  name: string;
  /** "0.7 mi, 25 mph" */
  detail: string;
  startM: number;
  endM: number;
}

type Ground = 'town' | 'road' | 'highway';
type Slope = 'climb' | 'descent' | 'level';
interface Span {
  ground: Ground;
  slope: Slope;
  startM: number;
  endM: number;
}

const MAX_LEGS = 8;
/** A hill worth its own stretch: this much height gained or lost without giving more than a third of it back. */
const HILL_M = 45;

const groundOf = (mph: number): Ground => (mph < 40 ? 'town' : mph < 55 ? 'road' : 'highway');

/** Marks each profile point climb / descent / level, from turning points at least HILL_M apart in height. */
function slopes(profile: readonly SpeedProfilePoint[]): Slope[] {
  const out: Slope[] = profile.map(() => 'level');
  const el = profile.map((p) => p.elevationM);
  if (el.some((e) => e === undefined)) return out;
  const e = el as number[];
  const back = HILL_M / 3;
  let from = 0;
  let hi = 0;
  let lo = 0;
  const mark = (a: number, b: number) => {
    const rise = e[b] - e[a];
    // Less than about 1.5% on average is a level road that happens to end higher.
    const run = profile[b].distanceM - profile[a].distanceM;
    if (Math.abs(rise) < HILL_M || run <= 0 || Math.abs(rise) / run < 0.015) return;
    for (let i = a; i <= b; i++) out[i] = rise > 0 ? 'climb' : 'descent';
  };
  let dir: 1 | -1 | 0 = 0;
  for (let i = 1; i < e.length; i++) {
    if (dir >= 0 && e[i] > e[hi]) hi = i;
    if (dir <= 0 && e[i] < e[lo]) lo = i;
    if (dir === 0) {
      if (e[i] > e[hi]) hi = i;
      if (e[i] < e[lo]) lo = i;
      if (e[i] - e[lo] >= back) {
        dir = 1;
        from = lo;
        hi = i;
      } else if (e[hi] - e[i] >= back) {
        dir = -1;
        from = hi;
        lo = i;
      }
    } else if (dir === 1 && e[hi] - e[i] >= back) {
      mark(from, hi);
      from = hi;
      lo = i;
      dir = -1;
    } else if (dir === -1 && e[i] - e[lo] >= back) {
      mark(from, lo);
      from = lo;
      hi = i;
      dir = 1;
    }
  }
  if (dir === 1) mark(from, hi);
  if (dir === -1) mark(from, lo);
  return out;
}

const same = (a: Span, b: Span) => a.ground === b.ground && a.slope === b.slope;

/** Joins neighbours that match, then folds the shortest stretch into the longer neighbour until all are long enough. */
function tidy(spans: Span[], minM: number): Span[] {
  let list = spans.map((s) => ({ ...s }));
  const join = () => {
    const out: Span[] = [];
    for (const s of list) {
      const last = out[out.length - 1];
      if (last && same(last, s)) last.endM = s.endM;
      else out.push(s);
    }
    list = out;
  };
  join();
  while (list.length > 1) {
    let k = 0;
    for (let i = 1; i < list.length; i++) if (list[i].endM - list[i].startM < list[k].endM - list[k].startM) k = i;
    const len = list[k].endM - list[k].startM;
    if (len >= minM && list.length <= MAX_LEGS) break;
    const before = list[k - 1];
    const after = list[k + 1];
    const into = !before ? after : !after ? before : before.endM - before.startM >= after.endM - after.startM ? before : after;
    if (into === before) into.endM = list[k].endM;
    else into.startM = list[k].startM;
    list.splice(k, 1);
    join();
  }
  return list;
}

/** The street used for most of a stretch, when the route names one. */
function mainStreet(maneuvers: readonly Maneuver[], startM: number, endM: number): string | undefined {
  const by = new Map<string, number>();
  for (let i = 0; i < maneuvers.length; i++) {
    const street = maneuvers[i].street;
    if (!street) continue;
    const a = Math.max(startM, maneuvers[i].distanceM);
    const b = Math.min(endM, maneuvers[i + 1]?.distanceM ?? endM);
    if (b > a) by.set(street, (by.get(street) ?? 0) + (b - a));
  }
  const best = [...by].sort((x, y) => y[1] - x[1])[0];
  return best && best[1] >= (endM - startM) * 0.5 ? best[0] : undefined;
}

function usualLimitMph(points: readonly SpeedProfilePoint[], startM: number, endM: number): number | undefined {
  const by = new Map<number, number>();
  for (let i = 0; i < points.length - 1; i++) {
    const p = points[i];
    if (p.distanceM < startM || p.distanceM >= endM || p.limitMs === undefined) continue;
    const mph = Math.round(msToMph(p.limitMs) / 5) * 5;
    by.set(mph, (by.get(mph) ?? 0) + points[i + 1].distanceM - p.distanceM);
  }
  return [...by].sort((x, y) => y[1] - x[1])[0]?.[0];
}

const feet = (m: number) => `${(Math.round(metersToFeet(m) / 10) * 10).toLocaleString('en-US')} ft`;

export function buildLegs(
  profile: readonly SpeedProfilePoint[],
  maneuvers: readonly Maneuver[] = [],
  places: { from?: string; to?: string } = {},
): Leg[] {
  if (profile.length < 2) return [];
  const total = profile[profile.length - 1].distanceM;
  const slope = slopes(profile);
  const spans: Span[] = [];
  for (let i = 0; i < profile.length - 1; i++) {
    const mph = msToMph(profile[i].limitMs ?? profile[i].speedMs);
    const ground = groundOf(Math.round(mph));
    spans.push({ ground, slope: ground === 'town' ? 'level' : slope[i], startM: profile[i].distanceM, endM: profile[i + 1].distanceM });
  }
  const legs = tidy(spans, Math.max(500, total * 0.05));
  const elevationAt = (m: number) => {
    let best = profile[0];
    for (const p of profile) if (Math.abs(p.distanceM - m) < Math.abs(best.distanceM - m)) best = p;
    return best.elevationM;
  };
  const used = new Set<string>();
  const named = legs.map((leg, i) => {
    const first = i === 0;
    const last = i === legs.length - 1;
    const street = mainStreet(maneuvers, leg.startM, leg.endM);
    const end = elevationAt(leg.endM);
    let name: string;
    if (leg.slope !== 'level' && end !== undefined) name = leg.slope === 'climb' ? `Climb to ${feet(end)}` : `Down to ${feet(end)}`;
    else if (first && leg.ground === 'town') name = places.from ? `Out of ${places.from}` : 'Setting off';
    else if (last && leg.ground === 'town') name = places.to ? `Into ${places.to}` : 'Arriving';
    else if (street) name = `Along ${street}`;
    else name = leg.ground === 'town' ? 'Slower streets' : leg.ground === 'road' ? 'Open road' : 'Highway';
    if (used.has(name)) name = `${name}, again`;
    used.add(name);
    const mph = usualLimitMph(profile, leg.startM, leg.endM);
    return {
      id: `leg-${i}`,
      name,
      startM: leg.startM,
      endM: leg.endM,
      limit: mph ? `, ${mph} mph` : '',
    };
  });
  // Long stretches of a road trip are cut into parts, so no single one holds hours of cues.
  const longest = Math.max(20 * 1609.344, total / MAX_LEGS);
  const out: Leg[] = [];
  for (const { name, startM, endM, limit } of named) {
    const parts = Math.max(1, Math.ceil((endM - startM) / longest - 0.25));
    const size = (endM - startM) / parts;
    for (let k = 0; k < parts; k++) {
      const a = startM + k * size;
      const b = startM + (k + 1) * size;
      out.push({
        id: `leg-${out.length}`,
        name: parts > 1 ? `${name}, part ${k + 1}` : name,
        detail: `${formatMiles(b - a)}${limit}`,
        startM: a,
        endM: b,
      });
    }
  }
  out[out.length - 1].endM = Infinity;
  return out;
}
