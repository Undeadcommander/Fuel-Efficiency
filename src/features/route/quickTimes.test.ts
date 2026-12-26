import { describe, expect, it } from 'vitest';
import { quickTimes } from './quickTimes';

describe('quickTimes', () => {
  const ny = 'America/New_York';
  const list = (iso: string, zone: string) => quickTimes(new Date(iso), zone).map((t) => [t.label, t.iso]);

  it('rounds up to 5 minutes and puts the evening and the morning in the start\'s own time zone', () => {
    // 9:52 in New York, 6:52 in Los Angeles
    expect(list('2026-07-10T13:52:10Z', ny)).toEqual([
      ['Now', undefined],
      ['In 30 minutes', '2026-07-10T14:25:00.000Z'],
      ['In 1 hour', '2026-07-10T14:55:00.000Z'],
      ['This evening', '2026-07-10T22:00:00.000Z'],
      ['Tomorrow morning', '2026-07-11T12:00:00.000Z'],
    ]);
    expect(list('2026-07-10T13:52:10Z', 'America/Los_Angeles')[3]).toEqual(['This evening', '2026-07-11T01:00:00.000Z']);
  });

  it('offers tomorrow evening, after the morning, once this evening is close or gone', () => {
    // 18:30 on the last day of the month
    expect(list('2026-07-31T22:30:00Z', ny).slice(3)).toEqual([
      ['Tomorrow morning', '2026-08-01T12:00:00.000Z'],
      ['Tomorrow evening', '2026-08-01T22:00:00.000Z'],
    ]);
  });
});
