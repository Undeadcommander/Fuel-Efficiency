import { describe, expect, it } from 'vitest';
import { describeDeparture, fromZonedInputValue, toZonedInputValue, zoneAbbreviation } from './departure';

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
