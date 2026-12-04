/**
 * Efficiency <-> exhilaration levels and the math every engine shares.
 * PARENT-OWNED: workstreams read from here so cue generation, route scoring
 * and coaching all agree on what a style means.
 */
import type { DrivingStyle, EfficiencyLevel, EfficiencyLevelId, StyleDynamics, StyleWeights } from './types';

export const EFFICIENCY_LEVELS: readonly EfficiencyLevel[] = [
  {
    id: 'hypermile',
    name: 'Hypermiler',
    exhilaration: 0,
    tagline: 'Every drop counts. Patient launches, long coasts, lowest possible fuel use.',
  },
  {
    id: 'eco',
    name: 'Eco',
    exhilaration: 25,
    tagline: 'Efficient and relaxed, with some slack for traffic and comfort.',
  },
  {
    id: 'balanced',
    name: 'Balanced',
    exhilaration: 50,
    tagline: 'Smart habits that never feel slow. The best fuel per unit of effort.',
  },
  {
    id: 'spirited',
    name: 'Spirited',
    exhilaration: 75,
    tagline: 'Enjoy the drive: brisk pulls, better roads, still nothing wasted.',
  },
  {
    id: 'exhilarating',
    name: 'Exhilarating',
    exhilaration: 100,
    tagline: 'The most fun legal drive. Efficiency only where it costs no fun.',
  },
] as const;

export const DEFAULT_STYLE: DrivingStyle = {
  exhilaration: 25,
  levelId: 'eco',
  preferences: {
    preferTwistyRoads: false,
    avoidHighways: false,
    avoidTolls: false,
    maxExtraTimePct: 15,
  },
};

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export function levelById(id: EfficiencyLevelId): EfficiencyLevel {
  return EFFICIENCY_LEVELS.find((l) => l.id === id) ?? EFFICIENCY_LEVELS[1];
}

/** Nearest preset for any 0-100 exhilaration value. */
export function levelForExhilaration(exhilaration: number): EfficiencyLevel {
  let best = EFFICIENCY_LEVELS[0];
  for (const level of EFFICIENCY_LEVELS) {
    if (Math.abs(level.exhilaration - exhilaration) < Math.abs(best.exhilaration - exhilaration)) best = level;
  }
  return best;
}

/** Returns a style with `levelId` synced to `exhilaration` (clamped 0-100). */
export function withExhilaration(style: DrivingStyle, exhilaration: number): DrivingStyle {
  const x = Math.round(Math.min(100, Math.max(0, exhilaration)));
  return { ...style, exhilaration: x, levelId: levelForExhilaration(x).id };
}

/**
 * Weights used to rank routes and trade off cues.
 * t=0  -> fuel 0.78, time 0.20, fun 0.02
 * t=1  -> fuel 0.15, time 0.30, fun 0.55
 * `preferTwistyRoads` shifts a little more weight to fun at any level.
 */
export function styleToWeights(style: DrivingStyle): StyleWeights {
  const t = clamp01(style.exhilaration / 100);
  let fuel = lerp(0.78, 0.15, t);
  let fun = lerp(0.02, 0.55, t);
  if (style.preferences.preferTwistyRoads) {
    const shift = Math.min(0.1, fuel - 0.1);
    fuel -= shift;
    fun += shift;
  }
  const time = 1 - fuel - fun;
  return { fuel, time, fun };
}

/** Below this exhilaration (and without "prefer twisty roads") the thrilling route is not requested. */
export const THRILL_MIN_EXHILARATION = 50;

/**
 * Whether (and how hard) to ask TomTom for a thrilling route.
 * 'off' skips that call for Hypermiler/Eco so default users spend 2 calls instead of 3;
 * 'normal' starts at Balanced (50, where fun weight reaches ~0.285); 'high' is Spirited+ or preferTwistyRoads.
 */
export function thrillLevel(style: DrivingStyle): 'off' | 'normal' | 'high' {
  if (style.exhilaration >= 75 || style.preferences.preferTwistyRoads) return 'high';
  return style.exhilaration >= THRILL_MIN_EXHILARATION ? 'normal' : 'off';
}

/** Concrete driving dynamics for a style (vehicle limits are applied by the engines). */
export function styleDynamics(style: DrivingStyle): StyleDynamics {
  const t = clamp01(style.exhilaration / 100);
  const targetAccelMs2 = lerp(0.9, 3.6, t * t * 0.6 + t * 0.4);
  const accelIntensity: StyleDynamics['accelIntensity'] =
    t < 0.2 ? 'gentle' : t < 0.55 ? 'moderate' : t < 0.85 ? 'brisk' : 'spirited';
  return {
    targetAccelMs2,
    accelIntensity,
    coastPreference: lerp(1, 0.35, t),
    // Every style cruises at the posted limit, never above it (user decision 2026-12-03): cruising a few mph
    // under saves little and puts you out of step with traffic. Savings come from launches, coasting and stops.
    maxCruiseFractionOfLimit: 1,
    brakeDecelMs2: lerp(1.2, 3.2, t),
    lateralAccelMs2: lerp(1.8, 4.5, t),
  };
}
