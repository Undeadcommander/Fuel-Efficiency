// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAppStore, type Step } from '../state/store';
import { useBackCloses } from './backCloses';
import { goTo } from './goTo';
import { startScreenHistory } from './screenHistory';

const step = () => useAppStore.getState().step;
const settle = () => new Promise((r) => setTimeout(r, 30));
const go = async (n: number) => {
  window.history.go(n);
  await settle();
};
let stop: () => void;

beforeEach(() => {
  window.history.pushState(null, '');
  useAppStore.setState({ step: 'route' });
  stop = startScreenHistory();
});
afterEach(() => {
  stop();
  cleanup();
});

it('Back and Forward go between the screens, at one address', async () => {
  const { href } = window.location;
  goTo('vehicle');
  goTo('drives');
  await go(-1);
  expect(step()).toBe('vehicle');
  await go(-1);
  expect(step()).toBe('route');
  await go(2);
  expect(step()).toBe('drives');
  expect(window.location.href).toBe(href);
});

it('a plan that opens by itself is a screen too, and another screen after Back replaces what was ahead', async () => {
  const before = window.history.length;
  useAppStore.setState({ step: 'plan' });
  await go(-1);
  expect(step()).toBe('route');
  goTo('drives');
  expect(window.history.length).toBe(before + 1);
  await go(-1);
  expect(step()).toBe('route');
});

it('the places on Your car are one screen', async () => {
  goTo('vehicle');
  const { length } = window.history;
  for (const s of ['style', 'vehicle'] as Step[]) goTo(s);
  expect(window.history.length).toBe(length);
  await go(-1);
  expect(step()).toBe('route');
});

it('goes on after a reload', async () => {
  goTo('drives');
  stop();
  stop = startScreenHistory();
  await go(-1);
  expect(step()).toBe('route');
});

it('Back first closes what is open over the screen', async () => {
  const closed = vi.fn();
  const Layer = ({ open, name }: { open: boolean; name: string }) => (useBackCloses(open, () => closed(name)), null);
  goTo('drives');
  const { rerender } = render(<><Layer open name="page" /><Layer open name="menu" /></>);
  await go(-1);
  expect(closed.mock.calls).toEqual([['menu']]);
  expect(step()).toBe('drives');
  rerender(<><Layer open name="page" /><Layer open={false} name="menu" /></>);
  await go(-1);
  expect(closed).toHaveBeenLastCalledWith('page');
  rerender(<></>);
  await go(-1);
  expect(step()).toBe('route');
  expect(closed).toHaveBeenCalledTimes(2);
});

it('comes back to Your car itself, not to the place in it that was asked for', async () => {
  goTo('style');
  goTo('drives');
  await go(-1);
  expect(step()).toBe('vehicle');
});
