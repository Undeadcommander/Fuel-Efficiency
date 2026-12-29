/** Small pure math, validation, and string helpers shared across client, engine, and server. */

export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

export const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** Like clamp01, but treats non-finite inputs (NaN / ±Infinity) as 0. */
export const clamp01Finite = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

export const finite = (x: unknown, lo = -Infinity, hi = Infinity): x is number =>
  typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;

/** Smallest unsigned angular difference in degrees [0, 180]. */
export function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** 1 -> "1st", 2 -> "2nd", 21 -> "21st". */
export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

export const capitalize = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
