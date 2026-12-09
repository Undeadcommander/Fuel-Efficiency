// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { useAppStore } from '../../state/store';
import { useStartTimeZone } from './useStartTimeZone';

// The device is in Los Angeles; the start is in New York (the default time is picked against the device clock).
const originalTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'America/Los_Angeles';
});
afterAll(() => {
  timeZoneSpy.mockRestore();
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const timeZoneSpy = vi.spyOn(api, 'timeZone');

beforeEach(() => {
  timeZoneSpy.mockReset();
  useAppStore.setState({ departTimeZone: undefined, departAt: undefined });
});
afterEach(() => cleanup());

describe('useStartTimeZone', () => {
  it('keeps the chosen instant when the zone is first resolved (the default time was picked against the device clock)', async () => {
    timeZoneSpy.mockResolvedValue({ timeZone: 'America/New_York' } as never);
    const departAt = '2027-01-15T22:30:00.000Z';
    useAppStore.setState({ departAt });
    renderHook(() => useStartTimeZone({ lat: 40.71, lng: -74.0 }));
    await waitFor(() => expect(useAppStore.getState().departTimeZone).toBe('America/New_York'));
    expect(useAppStore.getState().departAt).toBe(departAt);
  });

  it('keeps the wall-clock time when the start moves between two known zones', async () => {
    timeZoneSpy.mockImplementation((async (p: { lat: number }) =>
      ({ timeZone: p.lat > 40 ? 'America/New_York' : 'America/Los_Angeles' })) as never);
    // 5:30 PM EST
    useAppStore.setState({ departAt: '2027-01-15T22:30:00.000Z' });
    const { rerender } = renderHook(({ start }) => useStartTimeZone(start), {
      initialProps: { start: { lat: 40.71, lng: -74.0 } },
    });
    await waitFor(() => expect(useAppStore.getState().departTimeZone).toBe('America/New_York'));
    act(() => rerender({ start: { lat: 34.05, lng: -118.24 } }));
    await waitFor(() => expect(useAppStore.getState().departTimeZone).toBe('America/Los_Angeles'));
    // 5:30 PM PST
    expect(useAppStore.getState().departAt).toBe('2027-01-16T01:30:00.000Z');
  });
});
