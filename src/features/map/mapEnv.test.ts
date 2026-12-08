// @vitest-environment jsdom
/** App header chip and the map's tile provider share ONE /api/health request. */
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HealthResponse } from '../../shared/api';

const fetchMock = vi.fn<(...args: unknown[]) => Promise<Response>>();
const health = (tomtomConfigured: boolean) =>
  ({ ok: true, json: async () => ({ ok: true, tomtomConfigured }) as unknown as HealthResponse }) as Response;

const { getHealth, resetHealthCache } = await import('../../api/client');
const { useMapProviders, resetMapProvidersCache } = await import('./mapEnv');

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  resetHealthCache();
  resetMapProvidersCache();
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

describe('useMapProviders synchronous init', () => {
  it('starts ready (no loading state, no extra request) once /api/health has resolved', async () => {
    fetchMock.mockResolvedValue(health(true));
    const first = renderHook(() => useMapProviders());
    expect(first.result.current.status).toBe('loading');
    await waitFor(() => expect(first.result.current).toEqual({ status: 'ready', tomtom: true }));
    first.unmount();

    const second = renderHook(() => useMapProviders());
    // The very first render is already settled: the basemap never has to guess a provider.
    expect(second.result.current).toEqual({ status: 'ready', tomtom: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('starts ready without TomTom when health said it is not configured', async () => {
    fetchMock.mockResolvedValue(health(false));
    const first = renderHook(() => useMapProviders());
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    first.unmount();
    expect(renderHook(() => useMapProviders()).result.current).toEqual({ status: 'ready', tomtom: false });
  });
});
