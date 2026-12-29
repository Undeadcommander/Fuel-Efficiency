// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const planEngine = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('./state/store', () => ({ loadPlanEngine: planEngine, registerPlanViewOpener: vi.fn() }));
vi.mock('./features/plan/DrivePlanView', () => ({ DrivePlanView: () => null }));
vi.mock('./features/drives/saved/RatePlannedDrive', () => ({ RatePlannedDrive: () => null }));

beforeEach(() => {
  vi.resetModules();
  planEngine.mockClear();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const load = async () => ({ ...(await import('./lazyScreens')), ...(await import('./features/map/mapDrawn')) });

it("starts the next screen's code only once the map has drawn", async () => {
  const { prefetchLikelyNext, markMapDrawn } = await load();
  prefetchLikelyNext('route', true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(planEngine).not.toHaveBeenCalled();
  markMapDrawn();
  await vi.advanceTimersByTimeAsync(0);
  expect(planEngine).toHaveBeenCalledTimes(1);
});

it('does not wait forever for a map that never comes, nor start after it was called off', async () => {
  const { prefetchLikelyNext } = await load();
  prefetchLikelyNext('route', true)();
  await vi.advanceTimersByTimeAsync(7000);
  expect(planEngine).not.toHaveBeenCalled();
  prefetchLikelyNext('route', true);
  await vi.advanceTimersByTimeAsync(7000);
  expect(planEngine).toHaveBeenCalledTimes(1);
});
