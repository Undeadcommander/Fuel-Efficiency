import { describe, expect, it } from 'vitest';
import { describeDeparture, fromZonedInputValue, toLocalInputValue, toZonedInputValue, zoneAbbreviation } from './departure';

describe('route-local departure times', () => {
  it('reads the typed wall-clock time in the route zone, not the device zone', () => {
    // 5:30 PM in San Francisco in December is PST (UTC-8).
    expect(fromZonedInputValue('2026-12-03T17:30', 'America/Los_Angeles')).toBe('2026-12-04T01:30:00.000Z');
    // Same typed time in New York is EST (UTC-5).
    expect(fromZonedInputValue('2026-12-03T17:30', 'America/New_York')).toBe('2026-12-03T22:30:00.000Z');
  });

  it('handles daylight saving and zones without it', () => {
    expect(fromZonedInputValue('2026-07-04T08:00', 'America/New_York')).toBe('2026-07-04T12:00:00.000Z'); // EDT
    expect(fromZonedInputValue('2026-07-04T08:00', 'America/Phoenix')).toBe('2026-07-04T15:00:00.000Z'); // MST all year
    expect(fromZonedInputValue('2027-03-14T03:30', 'America/Los_Angeles')).toBe('2027-03-14T10:30:00.000Z'); // just after spring-forward
    expect(fromZonedInputValue('2026-11-01T12:00', 'Pacific/Honolulu')).toBe('2026-11-01T22:00:00.000Z');
  });

  it('round-trips instant -> input value -> instant', () => {
    for (const tz of ['America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York', 'America/Anchorage']) {
      const iso = '2026-12-04T01:30:00.000Z';
      expect(fromZonedInputValue(toZonedInputValue(new Date(iso), tz), tz)).toBe(iso);
    }
  });

  it('labels times with the route zone', () => {
    expect(describeDeparture('2026-12-04T01:30:00.000Z', 'America/Los_Angeles')).toMatch(/5:30\sPM PST/);
    expect(zoneAbbreviation('America/New_York', new Date('2026-07-04T12:00:00Z'))).toBe('EDT');
  });

  it('rejects malformed input', () => {
    expect(fromZonedInputValue('not a date', 'America/Chicago')).toBeUndefined();
    expect(fromZonedInputValue('', 'America/Chicago')).toBeUndefined();
  });
});

describe('departure edge cases', () => {
  it('maps a nonexistent spring-forward wall time to the later instant instead of an hour back', () => {
    // 02:30 on 2027-03-14 does not exist in Los Angeles; it must not move before 03:00 PDT.
    expect(fromZonedInputValue('2027-03-14T02:30', 'America/Los_Angeles')).toBe('2027-03-14T10:30:00.000Z');
    expect(fromZonedInputValue('2027-03-14T02:00', 'America/Los_Angeles')).toBe('2027-03-14T10:00:00.000Z');
    expect(fromZonedInputValue('2027-03-14T01:30', 'America/Los_Angeles')).toBe('2027-03-14T09:30:00.000Z');
  });

  it('zero-pads short years and does not map years 0-99 into the 1900s', () => {
    expect(toZonedInputValue(new Date(Date.UTC(2, 0, 1, 12)), 'UTC').startsWith('0002-')).toBe(false);
    const d = new Date(0);
    d.setUTCFullYear(2, 5, 3);
    d.setUTCHours(12, 0, 0, 0);
    expect(toZonedInputValue(d, 'UTC')).toBe('0002-06-03T12:00');
    expect(fromZonedInputValue('0002-06-03T12:00', 'UTC')).toBe(d.toISOString());
    const local = new Date(2020, 0, 1);
    local.setFullYear(5);
    expect(toLocalInputValue(local).startsWith('0005-')).toBe(true);
  });
});
