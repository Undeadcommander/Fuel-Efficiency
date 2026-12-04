// @vitest-environment jsdom
/** App header chip and the map's tile provider share ONE /api/health request. */
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HealthResponse } from '../../shared/api';

const fetchMock = vi.fn<(...args: unknown[]) => Promise<Response>>();
const health = (tomtomConfigured: boolean) =>
  ({ ok: true, json: async () => ({ ok: true, tomtomConfigured }) as unknown as HealthResponse }) as Response;

const { getHealth, resetHealthCache } = await import('../../api/client');
const { useMapProviders } = await import('./mapEnv');

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  resetHealthCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getHealth sharing', () => {
  it('makes one request for the app chip and the map together, and reuses it later', async () => {
    fetchMock.mockResolvedValue(health(true));
    const [a, b] = await Promise.all([getHealth(), getHealth()]);
    expect(a).toBe(b);
    const { result } = renderHook(() => useMapProviders());
    await waitFor(() => expect(result.current).toEqual({ status: 'ready', tomtom: true }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failure: the next call retries, and the map falls back to no TomTom meanwhile', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const first = renderHook(() => useMapProviders());
    await waitFor(() => expect(first.result.current).toEqual({ status: 'ready', tomtom: false }));
    fetchMock.mockResolvedValueOnce(health(true));
    const second = renderHook(() => useMapProviders());
    await waitFor(() => expect(second.result.current).toEqual({ status: 'ready', tomtom: true }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
