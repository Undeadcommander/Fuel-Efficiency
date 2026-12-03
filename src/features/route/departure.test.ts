import { describe, expect, it } from 'vitest';
import { defaultDepartTime, departureProblem, fromLocalInputValue, toLocalInputValue } from './departure';

describe('departure helpers', () => {
  it('round-trips datetime-local values in local time', () => {
    const d = new Date(2026, 11, 3, 17, 30);
    expect(toLocalInputValue(d)).toBe('2026-12-03T17:30');
    expect(fromLocalInputValue('2026-12-03T17:30')).toBe(d.toISOString());
    expect(fromLocalInputValue('')).toBeUndefined();
    expect(fromLocalInputValue('nonsense')).toBeUndefined();
  });

  it('defaults to ~30 minutes ahead, on a 5-minute mark', () => {
    const now = new Date(2026, 11, 3, 8, 2, 41);
    const d = defaultDepartTime(now);
    expect(d.getMinutes() % 5).toBe(0);
    expect(d.getTime() - now.getTime()).toBeGreaterThanOrEqual(30 * 60_000);
    expect(d.getTime() - now.getTime()).toBeLessThan(36 * 60_000);
  });

  it('rejects past, invalid and far-future times', () => {
    const now = new Date('2026-12-03T12:00:00Z');
    expect(departureProblem(undefined, now)).toMatch(/Pick/);
    expect(departureProblem('2026-12-03T11:00:00Z', now)).toMatch(/passed/);
    expect(departureProblem('2028-01-01T00:00:00Z', now)).toMatch(/year/);
    expect(departureProblem('2026-12-03T18:00:00Z', now)).toBeUndefined();
  });
});
