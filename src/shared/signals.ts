/**
 * Traffic-control helpers shared by the engine, store and UI. PARENT-OWNED.
 *
 * The user sets how often traffic lights are red on arrival (a default plus
 * per-light overrides); stop signs and all-way stops are always a full stop.
 */
import type { LatLng, SignalSettings, TrafficControl, TrafficControlKind } from './types';

/** US urban arterials: a light is red (or turns red before you get there) roughly 40 % of the time. */
export const DEFAULT_SIGNAL_SETTINGS: SignalSettings = { redChance: 0.4, pedestrianRedChance: 0.15, overrides: {}, redWaitS: 30, waitOverrides: {} };

/** Allowed range for a user-set red-light wait, s. */
export const RED_WAIT_RANGE_S = { min: 0, max: 300 } as const;

/** Chance a yield sign makes you stop (cross traffic present). */
export const YIELD_STOP_CHANCE = 0.25;

/** Typical wait when you do stop, s (a red light, a stop sign, a yield with traffic). Lights use the user's redWaitS instead. */
export const STOP_DWELL_S: Record<TrafficControlKind, number> = {
  signal: 30,
  'pedestrian-signal': 15,
  'stop-sign': 3,
  'all-way-stop': 5,
  yield: 4,
};

export const isLight = (k: TrafficControlKind): boolean => k === 'signal' || k === 'pedestrian-signal';

/**
 * Stable key for one traffic light that survives route refreshes and alternative routes
 * (~11 m grid on the light's location). Used for per-light red-chance overrides.
 */
export function signalKey(p: LatLng): string {
  return `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
}

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** Probability (0..1) that this control brings the car to a full stop, given the user's settings. */
export function stopChance(c: Pick<TrafficControl, 'kind' | 'lat' | 'lng'>, s: SignalSettings = DEFAULT_SIGNAL_SETTINGS): number {
  switch (c.kind) {
    case 'stop-sign':
    case 'all-way-stop':
      return 1;
    case 'yield':
      return YIELD_STOP_CHANCE;
    case 'signal':
    case 'pedestrian-signal': {
      const o = s.overrides[signalKey(c)];
      if (o !== undefined) return clamp01(o);
      return clamp01(c.kind === 'signal' ? s.redChance : s.pedestrianRedChance);
    }
  }
}

/** Expected wait (s) when this control does stop you: the user's red-light wait (or per-light override) for lights. */
export function stopWaitS(c: Pick<TrafficControl, 'kind' | 'lat' | 'lng'>, s: SignalSettings = DEFAULT_SIGNAL_SETTINGS): number {
  if (c.kind !== 'signal') return STOP_DWELL_S[c.kind];
  const o = s.waitOverrides?.[signalKey(c)];
  const w = o !== undefined ? o : s.redWaitS;
  return Number.isFinite(w) ? Math.min(RED_WAIT_RANGE_S.max, Math.max(RED_WAIT_RANGE_S.min, w)) : STOP_DWELL_S.signal;
}

/** Validate settings from storage or input; anything malformed falls back to the defaults. */
export function sanitizeSignalSettings(v: unknown): SignalSettings {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<SignalSettings>;
  const ok = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;
  const okWait = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= RED_WAIT_RANGE_S.min && x <= RED_WAIT_RANGE_S.max;
  const keyed = (src: unknown, valid: (x: unknown) => x is number) => {
    const out: Record<string, number> = {};
    if (src && typeof src === 'object') {
      for (const [k, x] of Object.entries(src).slice(0, 2000)) if (/^-?\d+\.\d{4},-?\d+\.\d{4}$/.test(k) && valid(x)) out[k] = x;
    }
    return out;
  };
  const overrides = keyed(o.overrides, ok);
  return {
    redChance: ok(o.redChance) ? o.redChance : DEFAULT_SIGNAL_SETTINGS.redChance,
    pedestrianRedChance: ok(o.pedestrianRedChance) ? o.pedestrianRedChance : DEFAULT_SIGNAL_SETTINGS.pedestrianRedChance,
    overrides,
    redWaitS: okWait(o.redWaitS) ? o.redWaitS : DEFAULT_SIGNAL_SETTINGS.redWaitS,
    waitOverrides: keyed(o.waitOverrides, okWait),
  };
}
