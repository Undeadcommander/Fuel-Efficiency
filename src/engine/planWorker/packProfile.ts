/**
 * The speed profile on its way out of the plan worker: columns of numbers, handed over instead of copied. As one object
 * per point, unpacking it held the page up for a second on a long trip (phone).
 */
import type { SpeedMode, SpeedProfilePoint } from '../../shared/types';

const MODES: readonly SpeedMode[] = ['accelerate', 'cruise', 'coast', 'brake', 'stopped'];
const COLUMNS = 5;

/** Per point: distance, speed, limit, elevation, index of the mode. NaN: not known. */
export type PackedProfile = Float64Array;

export function packProfile(profile: readonly SpeedProfilePoint[]): PackedProfile {
  const out = new Float64Array(profile.length * COLUMNS);
  profile.forEach((p, i) => {
    out.set([p.distanceM, p.speedMs, p.limitMs ?? NaN, p.elevationM ?? NaN, MODES.indexOf(p.mode)], i * COLUMNS);
  });
  return out;
}

export function unpackProfile(packed: PackedProfile): SpeedProfilePoint[] {
  const out = new Array<SpeedProfilePoint>(packed.length / COLUMNS);
  for (let i = 0, k = 0; i < out.length; i++, k += COLUMNS) {
    const limit = packed[k + 2]!;
    const elevation = packed[k + 3]!;
    const p: SpeedProfilePoint = { distanceM: packed[k]!, speedMs: packed[k + 1]!, mode: MODES[packed[k + 4]!]! };
    if (!Number.isNaN(limit)) p.limitMs = limit;
    if (!Number.isNaN(elevation)) p.elevationM = elevation;
    out[i] = p;
  }
  return out;
}
