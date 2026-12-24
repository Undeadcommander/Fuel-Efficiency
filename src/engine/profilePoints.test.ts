import { expect, it } from 'vitest';
import { profilePoints } from './routePlan';

const trip = (n: number) => {
  const speed = new Float64Array(n).map((_, i) => (i === 40_001 ? 0 : 25 + Math.sin(i / 50)));
  const elev = new Float64Array(n).map((_, i) => (i === 70_003 ? 900 : 100 * Math.sin(i / 4000)));
  const mode = new Uint8Array(n).map((_, i) => (i % 997 < 5 ? 3 : 1));
  const limit = new Float64Array(n).map((_, i) => (i < 33_333 ? 24.6 : 29.1));
  return [speed, elev, mode, limit] as const;
};

it('keeps every point of an ordinary trip', () => {
  expect(profilePoints(12_000, ...trip(12_000))).toHaveLength(12_000);
});

it('thins a very long one without losing a stop, a peak or a change of mode or limit', () => {
  const n = 130_000;
  const [speed, elev, mode, limit] = trip(n);
  const kept = profilePoints(n, speed, elev, mode, limit);
  expect(kept.length).toBeLessThan(15_000);
  expect([kept[0], kept.at(-1)]).toEqual([0, n - 1]);
  expect(kept).toEqual([...new Set(kept)].sort((a, b) => a - b));
  const has = new Set(kept);
  expect(has.has(40_001) && has.has(70_003) && has.has(33_333)).toBe(true);
  for (let i = 1; i < n; i++) if (mode[i] !== mode[i - 1]) expect(has.has(i)).toBe(true);
});
