/**
 * Spirited-drive preferences: what the driver wants from a drive beyond the global efficiency <-> exhilaration slider.
 *
 * - Hard filters (hide drives): drive time window, out-and-back allowed.
 * - Soft preferences (re-rank via bounded fit points, never touching the style's fun/fuel weight): road character,
 *   hills, stops tolerance, highway use.
 * - `allowPopulated` is applied by the server during discovery (DriveDiscoveryRequest.avoidPopulated), so changing it
 *   needs a new search; everything else re-ranks the drives already loaded, instantly.
 *
 * CONTRACT (parent-owned shape): keep these exported names and signatures.
 */
import type { DriveFit, SpiritedDrive } from '../../shared/types';
import type { Factor, RoadMetrics } from './fitModel';

export type RoadCharacterPref = 'flowing' | 'mixed' | 'technical';
export type HillsPref = 'flat' | 'some' | 'mountain';
export type HighwayPref = 'none' | 'little' | 'ok';

export interface DrivePreferences {
  /** Shortest drive to show, minutes (DRIVE_MINUTES_LIMITS.min = no lower limit). */
  minMinutes: number;
  /** Longest drive to show, minutes (DRIVE_MINUTES_LIMITS.max = no upper limit). */
  maxMinutes: number;
  roadCharacter: RoadCharacterPref;
  hills: HillsPref;
  /** Stops (lights + stop signs) per 10 miles the driver tolerates before a drive ranks lower. STOPS_NO_LIMIT = any. */
  maxStopsPer10Mi: number;
  highways: HighwayPref;
  /** Show out-and-back drives (false = real loops only). */
  allowOutAndBack: boolean;
  /** Allow loops through moderately populated areas (towns, suburbs). false => server aims loops away from them. */
  allowPopulated: boolean;
}

/**
 * The preferences that change how drives rank (preferenceFactors). The rest only filter the list (filterByPreferences)
 * or pick the search variant, so a drive-time or out-and-back change never needs the drives re-personalized.
 */
export type RankingPreferences = Pick<DrivePreferences, 'roadCharacter' | 'hills' | 'maxStopsPer10Mi' | 'highways'>;

export type DrivePresetId = 'balanced' | 'twisties' | 'mountain' | 'scenic' | 'easy';

export interface DrivePreset {
  id: DrivePresetId;
  label: string;
  /** One short line for the chip's title / helper text. */
  description: string;
  prefs: DrivePreferences;
}

/** Drive-time slider bounds and step, minutes. min means "no lower limit", max means "no upper limit". */
export const DRIVE_MINUTES_LIMITS = { min: 15, max: 240, step: 15 } as const;
/** Stops slider bounds; the top value means "any number of stops". */
export const STOPS_LIMITS = { min: 0, max: 6, step: 1 } as const;
export const STOPS_NO_LIMIT = STOPS_LIMITS.max;
/** Largest total fit-point swing (either sign) the soft preferences may add to one drive. */
export const MAX_PREFERENCE_POINTS = 15;

export const DRIVE_PRESETS: readonly DrivePreset[] = [
  {
    id: 'balanced',
    label: 'Balanced',
    description: 'A bit of everything, nothing filtered out.',
    prefs: { minMinutes: 15, maxMinutes: 240, roadCharacter: 'mixed', hills: 'some', maxStopsPer10Mi: 4, highways: 'little', allowOutAndBack: true, allowPopulated: true },
  },
  {
    id: 'twisties',
    label: 'Twisties',
    description: 'Tight, technical back roads away from town.',
    prefs: { minMinutes: 30, maxMinutes: 150, roadCharacter: 'technical', hills: 'some', maxStopsPer10Mi: 2, highways: 'none', allowOutAndBack: true, allowPopulated: false },
  },
  {
    id: 'mountain',
    label: 'Mountain climb',
    description: 'Big elevation, long climbs and descents.',
    prefs: { minMinutes: 45, maxMinutes: 240, roadCharacter: 'mixed', hills: 'mountain', maxStopsPer10Mi: 2, highways: 'little', allowOutAndBack: true, allowPopulated: false },
  },
  {
    id: 'scenic',
    label: 'Scenic cruise',
    description: 'Flowing sweepers and quiet roads, a longer outing.',
    prefs: { minMinutes: 60, maxMinutes: 240, roadCharacter: 'flowing', hills: 'some', maxStopsPer10Mi: 3, highways: 'little', allowOutAndBack: true, allowPopulated: false },
  },
  {
    id: 'easy',
    label: 'Easy cruiser',
    description: 'Short, gentle and relaxed.',
    prefs: { minMinutes: 15, maxMinutes: 90, roadCharacter: 'flowing', hills: 'flat', maxStopsPer10Mi: 4, highways: 'ok', allowOutAndBack: true, allowPopulated: true },
  },
];

export const DEFAULT_DRIVE_PRESET: DrivePresetId = 'balanced';
export const DEFAULT_DRIVE_PREFERENCES: DrivePreferences = DRIVE_PRESETS[0]!.prefs;

/** Why a drive was hidden by a hard filter. */
export type HiddenReason = 'too-short' | 'too-long' | 'out-and-back';

export interface PreferenceFilterResult {
  /** Drives that pass the hard filters, in the input order. */
  shown: SpiritedDrive[];
  /** Hidden drives with the first reason each failed. */
  hidden: Array<{ driveId: string; reason: HiddenReason }>;
}

const clampN = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const MAX_FACTOR_POINTS = 8;
const MI_PER_KM = 0.621371;

/**
 * Soft-preference factors for one drive, all 'practical' (never scaled by the style's fun weight). Each is a delta
 * from neutral so terrain and corners funScore already rewards are not counted twice. The summed magnitude is capped
 * at MAX_PREFERENCE_POINTS.
 */
export function preferenceFactors(drive: SpiritedDrive, m: RoadMetrics, prefs: RankingPreferences): Factor[] {
  const c = drive.character;
  const out: Factor[] = [];
  const add = (key: string, points: number, text: string) => {
    out.push({ key: `pref-${key}`, kind: 'practical', points: clampN(points, -MAX_FACTOR_POINTS, MAX_FACTOR_POINTS), text });
  };

  if (prefs.roadCharacter === 'technical') {
    const score = 0.5 * clampN((c.tightCornerShare - 0.3) / 0.4, -1, 1) + 0.5 * clampN((m.tightN - 0.3) / 0.4, -1, 1);
    add('character', MAX_FACTOR_POINTS * score, score >= 0 ? 'Tight & technical corners, as you asked for.' : 'Mostly gentle bends, less technical than you asked for.');
  } else if (prefs.roadCharacter === 'flowing') {
    const score = 0.6 * clampN((c.sweeperShare - 0.3) / 0.4, -1, 1) - 0.4 * clampN((c.tightCornerShare - 0.2) / 0.4, -1, 1);
    add('character', MAX_FACTOR_POINTS * score, score >= 0 ? 'Wide, flowing bends, as you asked for.' : 'Tighter and more technical than the flowing roads you asked for.');
  }

  if (prefs.hills !== 'some' && c.elevationKnown) {
    const h = clampN(0.5 * m.climbN + 0.3 * clampN(c.elevationRangeM / 500, 0, 1) + 0.2 * m.gradeN, 0, 1);
    if (prefs.hills === 'mountain') {
      add('hills', MAX_FACTOR_POINTS * (2 * h - 1) * (h >= 0.5 ? 1 : 0.75), h >= 0.5 ? 'Real climbs and elevation change, as you asked for.' : 'Flatter than the mountain driving you asked for.');
    } else {
      const pts = h <= 0.25 ? (MAX_FACTOR_POINTS / 2) * (1 - h / 0.25) : -MAX_FACTOR_POINTS * ((h - 0.25) / 0.75);
      add('hills', pts, h <= 0.25 ? 'Nice and flat, as you asked for.' : 'Hillier than you asked for.');
    }
  }

  if (prefs.maxStopsPer10Mi < STOPS_NO_LIMIT) {
    const per10Mi = c.stopsPer10Km / MI_PER_KM;
    const excess = per10Mi - prefs.maxStopsPer10Mi;
    if (excess > 0) add('stops', -Math.min(MAX_FACTOR_POINTS, excess * 3), 'More stop signs and lights than you like.');
  }

  if (prefs.highways === 'none' && m.motorway > 0.05) {
    add('highways', -Math.min(MAX_FACTOR_POINTS, (m.motorway - 0.05) * 30), 'Includes highway driving, which you wanted to avoid.');
  } else if (prefs.highways === 'little' && m.motorway > 0.15) {
    add('highways', -Math.min(5, (m.motorway - 0.15) * 15), 'More highway driving than you wanted.');
  }

  const total = out.reduce((s, f) => s + Math.abs(f.points), 0);
  const scale = total > MAX_PREFERENCE_POINTS ? MAX_PREFERENCE_POINTS / total : 1;
  return out.map((f) => ({ ...f, points: f.points * scale })).filter((f) => Math.abs(f.points) >= 0.5);
}

/** Hard filters: drive time window and out-and-back. Input order is preserved. */
export function filterByPreferences(drives: readonly SpiritedDrive[], fits: readonly DriveFit[], prefs: DrivePreferences): PreferenceFilterResult {
  const timeById = new Map(fits.map((f) => [f.driveId, f.timeS]));
  const shown: SpiritedDrive[] = [];
  const hidden: PreferenceFilterResult['hidden'] = [];
  for (const d of drives) {
    const minutes = (timeById.get(d.id) ?? d.route.travelTimeS) / 60;
    let reason: HiddenReason | undefined;
    if (prefs.minMinutes > DRIVE_MINUTES_LIMITS.min && minutes < prefs.minMinutes) reason = 'too-short';
    else if (prefs.maxMinutes < DRIVE_MINUTES_LIMITS.max && minutes > prefs.maxMinutes) reason = 'too-long';
    else if (!prefs.allowOutAndBack && d.shape === 'out-and-back') reason = 'out-and-back';
    if (reason) hidden.push({ driveId: d.id, reason });
    else shown.push(d);
  }
  return { shown, hidden };
}

/** True when every field equals that preset's prefs. */
export function matchesPreset(prefs: DrivePreferences, preset: DrivePresetId): boolean {
  const p = DRIVE_PRESETS.find((x) => x.id === preset);
  if (!p) return false;
  return (Object.keys(p.prefs) as Array<keyof DrivePreferences>).every((k) => prefs[k] === p.prefs[k]);
}

function num(v: unknown, fallback: number, lim: { min: number; max: number; step: number }): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  const snapped = lim.min + Math.round((clampN(v, lim.min, lim.max) - lim.min) / lim.step) * lim.step;
  return clampN(snapped, lim.min, lim.max);
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Coerces untrusted (e.g. localStorage) data to valid prefs, filling gaps from the defaults. Never throws. */
export function sanitizePreferences(raw: unknown): DrivePreferences {
  const d = DEFAULT_DRIVE_PREFERENCES;
  const r: Record<string, unknown> = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  let minMinutes = num(r.minMinutes, d.minMinutes, DRIVE_MINUTES_LIMITS);
  let maxMinutes = num(r.maxMinutes, d.maxMinutes, DRIVE_MINUTES_LIMITS);
  if (minMinutes > maxMinutes) [minMinutes, maxMinutes] = [maxMinutes, minMinutes];
  return {
    minMinutes,
    maxMinutes,
    roadCharacter: oneOf(r.roadCharacter, ['flowing', 'mixed', 'technical'], d.roadCharacter),
    hills: oneOf(r.hills, ['flat', 'some', 'mountain'], d.hills),
    maxStopsPer10Mi: num(r.maxStopsPer10Mi, d.maxStopsPer10Mi, STOPS_LIMITS),
    highways: oneOf(r.highways, ['none', 'little', 'ok'], d.highways),
    allowOutAndBack: typeof r.allowOutAndBack === 'boolean' ? r.allowOutAndBack : d.allowOutAndBack,
    allowPopulated: typeof r.allowPopulated === 'boolean' ? r.allowPopulated : d.allowPopulated,
  };
}
