// @vitest-environment jsdom
/** Verifies a transient failure loading the lazy usBoundary chunk never leaves status stuck on 'locating' and recovers on retry. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let failBoundary = false;

vi.mock('../../shared/usBoundary', async () => {
  if (failBoundary) {
    failBoundary = false;
    throw new TypeError('Failed to fetch dynamically imported module');
  }
  return await vi.importActual<typeof import('../../shared/usBoundary')>('../../shared/usBoundary');
});

const { useAppStore } = await import('../../state/store');
const { resetLocationCache, useLocationGate } = await import('./useLocationGate');

const PALO_ALTO = { lat: 37.4419, lng: -122.143 };

describe('useLocationGate lazy usBoundary retry', () => {
  beforeEach(() => {
    resetLocationCache();
    useAppStore.setState({ location: { status: 'unknown' } });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetLocationCache();
  });

  it('falls back to unavailable on chunk failure instead of sticking on locating, and recovers on retry', async () => {
    const watchPosition = vi.fn((ok: (p: GeolocationPosition) => void) => {
      ok({ coords: { latitude: PALO_ALTO.lat, longitude: PALO_ALTO.lng } } as GeolocationPosition);
      return 1;
    });
    vi.stubGlobal('navigator', {
      ...navigator,
      geolocation: { watchPosition, clearWatch: vi.fn(), getCurrentPosition: vi.fn() },
      permissions: undefined,
    });

    failBoundary = true;
    const { result } = renderHook(() => useLocationGate());
    await act(async () => {
      await result.current.locate();
    });
    expect(useAppStore.getState().location.status).toBe('unavailable');

    // Retry uses the cached fix and succeeds once the chunk loads.
    await act(async () => {
      const pos = await result.current.locate();
      expect(pos).toEqual(PALO_ALTO);
    });
    expect(useAppStore.getState().location.status).toBe('in-us');
  });
});
