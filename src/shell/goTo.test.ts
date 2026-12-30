// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const loads = vi.hoisted(() => ({ car: Promise.resolve() as Promise<unknown> }));
vi.mock('../lazyScreens', () => ({
  loadCarPage: () => loads.car,
  loadDrivePlanView: () => Promise.resolve(),
  loadRoutePlanner: () => Promise.resolve(),
  loadSpiritedDrives: () => Promise.resolve(),
}));
const { goTo, stay } = await import('./goTo');
const { pickedScreen, useAppStore } = await import('../state/store');

type Doc = { startViewTransition?: unknown };
const step = () => useAppStore.getState().step;
const start = vi.fn((cb: () => void) => {
  cb();
  return { ready: Promise.resolve(), finished: Promise.resolve() };
});
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => useAppStore.setState({ step: 'route' }));
afterEach(() => {
  delete (document as unknown as Doc).startViewTransition;
  loads.car = Promise.resolve();
  start.mockClear();
  vi.useRealTimers();
});

it('opens the screen at once where the browser cannot animate it', () => {
  const also = vi.fn();
  goTo('drives', also);
  expect(step()).toBe('drives');
  expect(also).toHaveBeenCalledTimes(1);
});

it('animates it, and of two quick picks only the last one opens', async () => {
  (document as unknown as Doc).startViewTransition = start;
  goTo('vehicle');
  goTo('drives');
  await settle();
  expect(start).toHaveBeenCalledTimes(1);
  expect(step()).toBe('drives');
});

it('does not wait long for a screen that is still downloading', async () => {
  vi.useFakeTimers();
  (document as unknown as Doc).startViewTransition = start;
  loads.car = new Promise(() => {});
  goTo('vehicle');
  await vi.advanceTimersByTimeAsync(399);
  expect(step()).toBe('route');
  await vi.advanceTimersByTimeAsync(2);
  expect(step()).toBe('vehicle');
  expect(start).not.toHaveBeenCalled();
});

it('opens a screen whose code is there without waiting', async () => {
  vi.useFakeTimers();
  (document as unknown as Doc).startViewTransition = start;
  goTo('drives');
  await vi.advanceTimersByTimeAsync(0);
  expect(step()).toBe('drives');
  expect(start).toHaveBeenCalledTimes(1);
});

it('can be called off until the screen opens', async () => {
  vi.useFakeTimers();
  (document as unknown as Doc).startViewTransition = start;
  goTo('drives');
  stay();
  await vi.advanceTimersByTimeAsync(1000);
  expect(step()).toBe('route');
});

it('moves within the Your car page without animating the whole of it', () => {
  (document as unknown as Doc).startViewTransition = start;
  useAppStore.setState({ step: 'vehicle' });
  goTo('style');
  expect(step()).toBe('style');
  expect(start).not.toHaveBeenCalled();
});

it('does not open a screen that was given up while the browser was getting its animation ready', async () => {
  const ready: Array<() => void> = [];
  (document as unknown as Doc).startViewTransition = (cb: () => void) => {
    ready.push(cb);
    return { ready: Promise.resolve(), finished: new Promise(() => {}) };
  };
  const also = vi.fn();
  goTo('drives', also);
  await settle();
  loads.car = new Promise(() => {});
  goTo('vehicle');
  ready[0]!();
  expect(step()).toBe('route');
  expect(also).not.toHaveBeenCalled();
  expect(pickedScreen.waiting).toBe(true);
  stay();
});

it('says that a screen is about to open, so that a plan arriving meanwhile does not open first', async () => {
  (document as unknown as Doc).startViewTransition = start;
  goTo('drives');
  expect(pickedScreen.waiting).toBe(true);
  await settle();
  expect(pickedScreen.waiting).toBe(false);
  goTo('vehicle');
  stay();
  expect(pickedScreen.waiting).toBe(false);
});
