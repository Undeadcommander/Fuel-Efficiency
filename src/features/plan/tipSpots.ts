/** Matches the car's coaching tips to the stretches of this drive where they apply. */
import { isLight } from '../../shared/signals';
import type { CoachCategory, CoachTip, DrivePlan, RouteCandidate, SpeedMode, SpeedProfilePoint } from '../../shared/types';
import { metersToMiles, msToMph } from '../../shared/units';

export interface DistanceSpan {
  startM: number;
  endM: number;
}

export interface PlacedTip {
  tip: CoachTip;
  /** Where it applies on this route, in order. */
  spans: DistanceSpan[];
  /** "12 places, first at mile 0.4" / "4.2 miles, from mile 3.1" */
  where: string;
}

/** Shown as the tips that matter most on a drive. */
export const MAX_ROUTE_TIPS = 6;

const IMPACT = { high: 3, medium: 2, low: 1 } as const;

function modeSpans(profile: readonly SpeedProfilePoint[], modes: readonly SpeedMode[], when: (p: SpeedProfilePoint) => boolean = () => true): DistanceSpan[] {
  const out: DistanceSpan[] = [];
  for (let i = 0; i < profile.length - 1; i++) {
    if (!modes.includes(profile[i].mode) || !when(profile[i])) continue;
    const last = out[out.length - 1];
    if (last && profile[i].distanceM - last.endM < 1) last.endM = profile[i + 1].distanceM;
    else out.push({ startM: profile[i].distanceM, endM: profile[i + 1].distanceM });
  }
  return out;
}

/** Sorted, with stretches closer than `gapM` joined and ones shorter than `minM` dropped. */
function tidy(spans: DistanceSpan[], gapM: number, minM: number): DistanceSpan[] {
  const out: DistanceSpan[] = [];
  for (const s of [...spans].sort((a, b) => a.startM - b.startM)) {
    const last = out[out.length - 1];
    if (last && s.startM - last.endM <= gapM) last.endM = Math.max(last.endM, s.endM);
    else out.push({ ...s });
  }
  return out.filter((s) => s.endM - s.startM >= minM);
}

function spansFor(category: CoachCategory, plan: DrivePlan, route: RouteCandidate | undefined): DistanceSpan[] {
  const p = plan.profile;
  const total = p[p.length - 1]?.distanceM ?? 0;
  const cueSpans = (kinds: string[]) =>
    plan.cues.filter((c) => kinds.includes(c.kind)).map((c) => ({ startM: c.atDistanceM, endM: c.endDistanceM ?? Math.min(total, c.atDistanceM + 300) }));
  switch (category) {
    case 'acceleration':
    case 'shifting':
      return tidy(modeSpans(p, ['accelerate']), 60, 40);
    case 'cruising': {
      const fast = tidy(modeSpans(p, ['cruise'], (x) => msToMph(x.limitMs ?? x.speedMs) >= 50), 400, 800);
      return fast.length ? fast : tidy(modeSpans(p, ['cruise']), 200, 400);
    }
    case 'coasting':
      return tidy(modeSpans(p, ['coast']), 60, 40);
    case 'braking':
      return tidy(modeSpans(p, ['brake']), 60, 20);
    case 'hybrid':
    case 'ev':
      return tidy(modeSpans(p, ['coast', 'brake']), 60, 60);
    case 'hills':
      return tidy(cueSpans(['hill-climb', 'hill-descent']), 200, 150);
    case 'traffic': {
      const slow = (route?.traffic ?? []).map((t) => ({ startM: t.startDistanceM, endM: t.endDistanceM }));
      const lights = (route?.trafficControls ?? [])
        .filter((c) => isLight(c.kind) && Number.isFinite(c.distanceM))
        .map((c) => ({ startM: Math.max(0, c.distanceM - 250), endM: Math.min(total, c.distanceM + 50) }));
      return tidy([...slow, ...lights], 100, 50);
    }
    case 'fun':
      return tidy(cueSpans(['fun']), 200, 100);
    default:
      return []; // climate and upkeep: any time, not a place
  }
}

function whereText(spans: readonly DistanceSpan[]): string {
  const first = `mile ${metersToMiles(spans[0].startM).toFixed(1)}`;
  if (spans.length === 1) return `${metersToMiles(spans[0].endM - spans[0].startM).toFixed(1)} miles, from ${first}`;
  return `${spans.length} places, first at ${first}`;
}

/** Every tip that has a place on this route, strongest first. */
export function placeTips(tips: readonly CoachTip[], plan: DrivePlan, route?: RouteCandidate): PlacedTip[] {
  const total = plan.profile[plan.profile.length - 1]?.distanceM || 1;
  const cache = new Map<CoachCategory, DistanceSpan[]>();
  const placed: Array<PlacedTip & { score: number }> = [];
  for (const tip of tips) {
    let spans = cache.get(tip.category);
    if (!spans) cache.set(tip.category, (spans = spansFor(tip.category, plan, route)));
    if (!spans.length) continue;
    const share = spans.reduce((s, x) => s + x.endM - x.startM, 0) / total;
    const score = (IMPACT[tip.impact] + (tip.estSavingsPct ?? 0) / 4) * (0.5 + Math.min(1, share * 2 + spans.length / 20));
    placed.push({ tip, spans, where: whereText(spans), score });
  }
  return placed.sort((a, b) => b.score - a.score).map(({ tip, spans, where }) => ({ tip, spans, where }));
}

/** At most one tip per stretch and three per drive, each shown once, for the drive list. */
export function tipsForLegs(placed: readonly PlacedTip[], legs: ReadonlyArray<{ id: string; startM: number; endM: number }>, max = 3): Map<string, PlacedTip> {
  const out = new Map<string, PlacedTip>();
  for (const p of placed.slice(0, MAX_ROUTE_TIPS)) {
    if (out.size >= max) break;
    let best: { id: string; m: number } | undefined;
    for (const leg of legs) {
      if (out.has(leg.id)) continue;
      const m = p.spans.reduce((s, x) => s + Math.max(0, Math.min(x.endM, leg.endM) - Math.max(x.startM, leg.startM)), 0);
      if (m > 0 && (!best || m > best.m)) best = { id: leg.id, m };
    }
    if (best) out.set(best.id, p);
  }
  return out;
}
