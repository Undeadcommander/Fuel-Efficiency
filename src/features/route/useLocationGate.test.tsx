// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../state/store';
import { prewarmLocation, resetLocationCache, useLocationGate } from './useLocationGate';

const PALO_ALTO = { lat: 37.4419, lng: -122.143 };

describe('useLocationGate', () => {
  beforeEach(() => {
    resetLocationCache();
    useAppStore.setState({ location: { status: 'unknown' } });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetLocationCache();
  });

  it('uses watchPosition for fast first fix, calls clearWatch immediately, and caches repeat calls in 0 ms', async () => {
    const clearWatch = vi.fn();
    const watchPosition = vi.fn((ok: (p: GeolocationPosition) => void) => {
      ok({ coords: { latitude: PALO_ALTO.lat, longitude: PALO_ALTO.lng } } as GeolocationPosition);
      return 42;
    });
    const getCurrentPosition = vi.fn();
    vi.stubGlobal('navigator', {
      ...navigator,
      geolocation: { watchPosition, clearWatch, getCurrentPosition },
      permissions: undefined,
    });

    const { result } = renderHook(() => useLocationGate());
    let first: { lat: number; lng: number } | undefined;
    await act(async () => {
      first = await result.current.locate();
    });
    expect(first).toEqual(PALO_ALTO);
    expect(watchPosition).toHaveBeenCalledTimes(1);
    expect(clearWatch).toHaveBeenCalledWith(42);
    expect(getCurrentPosition).not.toHaveBeenCalled();

    // Repeat click returns cached fix immediately without calling OS geolocation again.
    let second: { lat: number; lng: number } | undefined;
    await act(async () => {
      second = await result.current.locate();
    });
    expect(second).toEqual(PALO_ALTO);
    expect(watchPosition).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent locate calls into a single OS geolocation lookup', async () => {
    let fire!: (p: GeolocationPosition) => void;
    const getCurrentPosition = vi.fn((ok: (p: GeolocationPosition) => void) => {
      fire = ok;
    });
    vi.stubGlobal('navigator', {
      ...navigator,
      geolocation: { getCurrentPosition },
      permissions: undefined,
    });

    const { result } = renderHook(() => useLocationGate());
    const p1 = result.current.locate();
    const p2 = result.current.locate();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);

    await act(async () => {
      fire({ coords: { latitude: PALO_ALTO.lat, longitude: PALO_ALTO.lng } } as GeolocationPosition);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual(PALO_ALTO);
      expect(r2).toEqual(PALO_ALTO);
    });
  });

  it('prewarmLocation warms the cache silently when permission is granted and hydrates onAutoLocated immediately', async () => {
    const clearWatch = vi.fn();
    const watchPosition = vi.fn((ok: (p: GeolocationPosition) => void) => {
      ok({ coords: { latitude: PALO_ALTO.lat, longitude: PALO_ALTO.lng } } as GeolocationPosition);
      return 7;
    });
    vi.stubGlobal('navigator', {
      ...navigator,
      geolocation: { watchPosition, clearWatch, getCurrentPosition: vi.fn() },
      permissions: { query: vi.fn(async () => ({ state: 'granted' as PermissionState })) },
    });

    prewarmLocation();
    await waitFor(() => expect(useAppStore.getState().location.status).toBe('in-us'));
    expect(watchPosition).toHaveBeenCalledTimes(1);

    const onAutoLocated = vi.fn();
    renderHook(() => useLocationGate({ onAutoLocated }));
    expect(onAutoLocated).toHaveBeenCalledWith(PALO_ALTO);
    expect(watchPosition).toHaveBeenCalledTimes(1);
  });

  it('does not prompt during prewarmLocation when permission is prompt', async () => {
    const watchPosition = vi.fn();
    vi.stubGlobal('navigator', {
      ...navigator,
      geolocation: { watchPosition, clearWatch: vi.fn(), getCurrentPosition: vi.fn() },
      permissions: { query: vi.fn(async () => ({ state: 'prompt' as PermissionState })) },
    });

    prewarmLocation();
    await new Promise((r) => setTimeout(r, 15));
    expect(watchPosition).not.toHaveBeenCalled();
    expect(useAppStore.getState().location.status).toBe('unknown');
  });

  it('keeps the known position (and its status) when a refresh times out', async () => {
    useAppStore.setState({ location: { status: 'in-us', position: PALO_ALTO } });
    const getCurrentPosition = vi.fn((_ok: unknown, err: (e: GeolocationPositionError) => void) => {
      err({ code: 3, message: 'timeout' } as GeolocationPositionError);
    });
    vi.stubGlobal('navigator', { ...navigator, geolocation: { getCurrentPosition }, permissions: undefined });

    const { result } = renderHook(() => useLocationGate());
    let res: unknown = 'unset';
    await act(async () => {
      res = await result.current.locate();
    });
    expect(res).toBeUndefined();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().location).toEqual({ status: 'in-us', position: PALO_ALTO });
  });

  it('marks location unavailable when a first lookup fails and there is no earlier fix', async () => {
    const getCurrentPosition = vi.fn((_ok: unknown, err: (e: GeolocationPositionError) => void) => {
      err({ code: 3, message: 'timeout' } as GeolocationPositionError);
    });
    vi.stubGlobal('navigator', { ...navigator, geolocation: { getCurrentPosition }, permissions: undefined });
    const { result } = renderHook(() => useLocationGate());
    await act(async () => {
      await result.current.locate();
    });
    expect(useAppStore.getState().location.status).toBe('unavailable');
  });
});
