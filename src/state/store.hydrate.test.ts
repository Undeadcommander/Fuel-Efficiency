// @vitest-environment jsdom
/** Saved settings must survive a reload (hydration runs synchronously inside create()). */
import { describe, expect, it, vi } from 'vitest';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';

vi.mock('../api/client', () => ({ api: {} }));

describe('reload', () => {
  it('restores a saved vehicle and red-light settings', async () => {
    localStorage.setItem(
      'throttle-coach',
      JSON.stringify({
        state: { vehicle: CIVIC_2020, signals: { redChance: 0.65, redWaitS: 45, overrides: { '37.4499,-122.3989': 0.15 } } },
        version: 1,
      }),
    );
    const { useAppStore } = await import('./store');
    const s = useAppStore.getState();
    expect(useAppStore.persist.hasHydrated()).toBe(true);
    expect(s.vehicle?.id).toBe(CIVIC_2020.id);
    expect(s.signals).toMatchObject({ redChance: 0.65, redWaitS: 45, overrides: { '37.4499,-122.3989': 0.15 } });
  });
});
