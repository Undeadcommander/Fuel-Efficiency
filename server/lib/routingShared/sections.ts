/**
 * Contiguous road-kind partitions, interval merging, and speed-limit gap filling.
 */
import { mphToMs } from '../../../src/shared/units';
import type { RoadKind, RoadSection, SpeedLimitSection } from '../../../src/shared/types';

export interface Interval {
  start: number;
  end: number;
}

/** Merges overlapping/adjacent intervals (gap <= joinM). */
export function mergeIntervals(list: readonly Interval[], joinM = 1): Interval[] {
  const sorted = [...list].filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out.at(-1);
    if (last && i.start <= last.end + joinM) last.end = Math.max(last.end, i.end);
    else out.push({ ...i });
  }
  return out;
}

/**
 * Road sections: first a contiguous partition of the whole route into
 * motorway > urban > rural (so "the section at distance d" is always defined),
 * then overlay sections (tunnel / toll / unpaved) that may overlap it.
 */
export function buildRoadSections(
  lengthM: number,
  kinds: { motorway: Interval[]; urban: Interval[]; tunnel?: Interval[]; toll?: Interval[]; unpaved?: Interval[] },
): RoadSection[] {
  const motorway = mergeIntervals(kinds.motorway);
  const urban = mergeIntervals(kinds.urban);
  const cuts = new Set<number>([0, lengthM]);
  for (const i of [...motorway, ...urban]) {
    cuts.add(Math.max(0, Math.min(lengthM, i.start)));
    cuts.add(Math.max(0, Math.min(lengthM, i.end)));
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const inside = (list: Interval[], x: number) => list.some((i) => x >= i.start && x < i.end);
  const base: RoadSection[] = [];
  for (let k = 0; k < sorted.length - 1; k++) {
    const s = sorted[k];
    const e = sorted[k + 1];
    if (e - s < 0.5) {
      // Rounding slivers join the previous section instead of becoming their own.
      const prev = base.at(-1);
      if (prev) prev.endDistanceM = e;
      continue;
    }
    const mid = (s + e) / 2;
    const kind: RoadKind = inside(motorway, mid) ? 'motorway' : inside(urban, mid) ? 'urban' : 'rural';
    const last = base.at(-1);
    if (last && last.kind === kind) last.endDistanceM = e;
    else base.push({ startDistanceM: s, endDistanceM: e, kind });
  }
  if (!base.length && lengthM > 0) base.push({ startDistanceM: 0, endDistanceM: lengthM, kind: 'rural' });
  if (base.length) {
    base[0].startDistanceM = 0;
    base[base.length - 1].endDistanceM = lengthM;
  }
  const overlays: RoadSection[] = [];
  for (const kind of ['tunnel', 'toll', 'unpaved'] as const) {
    for (const i of mergeIntervals(kinds[kind] ?? [])) {
      overlays.push({ startDistanceM: Math.max(0, i.start), endDistanceM: Math.min(lengthM, i.end), kind });
    }
  }
  return [...base, ...overlays];
}

/** Road kind of the contiguous partition at distance d. */
export function roadKindAt(sections: readonly RoadSection[], d: number): RoadKind {
  for (const s of sections) {
    if (s.kind !== 'motorway' && s.kind !== 'urban' && s.kind !== 'rural') continue;
    if (d >= s.startDistanceM && d <= s.endDistanceM) return s.kind;
  }
  return 'rural';
}

/** Conservative US limits used only where the provider has no posted limit. */
export const DEFAULT_LIMIT_MS: Record<'motorway' | 'urban' | 'rural', number> = {
  motorway: mphToMs(55),
  urban: mphToMs(25),
  rural: mphToMs(45),
};

/**
 * Fills gaps in speed-limit coverage with conservative defaults for the road
 * kind, merges equal neighbors, and returns contiguous 0..lengthM sections.
 * Returns how many meters were estimated.
 */
export function completeSpeedLimits(
  known: readonly SpeedLimitSection[],
  roads: readonly RoadSection[],
  lengthM: number,
): { sections: SpeedLimitSection[]; estimatedM: number } {
  const sorted = [...known]
    .filter((s) => s.endDistanceM > s.startDistanceM && s.limitMs > 0)
    .sort((a, b) => a.startDistanceM - b.startDistanceM);
  const out: SpeedLimitSection[] = [];
  let estimatedM = 0;
  const push = (s: number, e: number, limitMs: number) => {
    if (e - s <= 0.01) return;
    const last = out.at(-1);
    if (last && Math.abs(last.limitMs - limitMs) < 0.05 && Math.abs(last.endDistanceM - s) < 0.5) last.endDistanceM = e;
    else out.push({ startDistanceM: s, endDistanceM: e, limitMs });
  };
  const fillGap = (s: number, e: number) => {
    // Split the gap by road kind so each part gets a sensible default.
    const base = roads.filter((r) => r.kind === 'motorway' || r.kind === 'urban' || r.kind === 'rural');
    let cursor = s;
    for (const r of base) {
      const a = Math.max(cursor, r.startDistanceM);
      const b = Math.min(e, r.endDistanceM);
      if (b > a) {
        if (a > cursor) push(cursor, a, DEFAULT_LIMIT_MS.rural);
        push(a, b, DEFAULT_LIMIT_MS[r.kind as 'motorway' | 'urban' | 'rural']);
        cursor = b;
      }
    }
    if (e > cursor) push(cursor, e, DEFAULT_LIMIT_MS.rural);
    estimatedM += e - s;
  };
  let cursor = 0;
  for (const s of sorted) {
    const start = Math.max(cursor, s.startDistanceM);
    const end = Math.min(lengthM, s.endDistanceM);
    if (end <= start) continue;
    if (start > cursor + 1) fillGap(cursor, start);
    push(Math.max(cursor, start), end, s.limitMs);
    cursor = end;
  }
  if (cursor < lengthM - 1) fillGap(cursor, lengthM);
  if (out.length) out[out.length - 1].endDistanceM = lengthM;
  return { sections: out, estimatedM };
}
