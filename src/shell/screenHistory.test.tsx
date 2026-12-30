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

const Open = ({ open = true, close = () => {} }) => (useBackCloses(open, close), null);

it('on the first screen too, Back first closes what is open, and then leaves', async () => {
  const closed = vi.fn();
  const first = window.history.length;
  const { rerender } = render(<Open close={closed} />);
  expect(window.history.length).toBe(first + 1);
  await go(-1);
  expect(closed).toHaveBeenCalledTimes(1);
  expect(window.history.state).toEqual({ step: 'route', n: 0 });
  // Closed some other way: that Back is not lost on the spare entry.
  rerender(<Open open={false} />);
  rerender(<Open close={closed} />);
  rerender(<Open open={false} />);
  const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
  await go(-1);
  expect(back).toHaveBeenCalledTimes(1);
  expect(window.history.state?.n).toBe(0);
  back.mockRestore();
  expect(closed).toHaveBeenCalledTimes(1);
});

it('closes one thing at a time on the first screen', async () => {
  const closed = vi.fn();
  render(<><Open close={() => closed('page')} /><Open close={() => closed('menu')} /></>);
  await go(-1);
  expect(closed.mock.calls).toEqual([['menu']]);
  await go(-1);
  expect(closed.mock.calls).toEqual([['menu'], ['page']]);
  expect(step()).toBe('route');
});

it('a screen picked in a menu on the first one takes the place of the spare entry', async () => {
  render(<Open />).unmount();
  const { length } = window.history;
  goTo('drives');
  expect(window.history.length).toBe(length);
  await go(-1);
  expect(window.history.state).toEqual({ step: 'route', n: 0 });
  expect(step()).toBe('route');
});

it('two Backs at once close what is open and go one screen back, also where the second cancels the way back', async () => {
  goTo('vehicle');
  goTo('drives');
  render(<Open />);
  const real = window.history.go.bind(window.history);
  const spy = vi.spyOn(window.history, 'go').mockImplementationOnce(() => real(-1));
  real(-1);
  await new Promise((r) => setTimeout(r, 300));
  spy.mockRestore();
  expect(window.history.state.n).toBe(1);
  expect(step()).toBe('vehicle');
});

it('a screen picked while the browser is still on its way back stays', async () => {
  goTo('vehicle');
  goTo('drives');
  render(<Open />);
  // The second Back cancels the way back, and the brand is clicked before that is put right.
  const real = window.history.go.bind(window.history);
  const spy = vi.spyOn(window.history, 'go').mockImplementationOnce(() => real(-1));
  real(-1);
  await settle();
  expect(window.history.state.n).toBe(0);
  goTo('route');
  await new Promise((r) => setTimeout(r, 250));
  spy.mockRestore();
  expect(step()).toBe('route');
  expect(window.history.state.step).toBe('route');
});

it('a screen picked just after Back closed something is the one the history is on', async () => {
  goTo('drives');
  render(<Open close={() => queueMicrotask(() => goTo('route'))} />);
  await go(-1);
  await settle();
  expect(step()).toBe('route');
  expect(window.history.state).toEqual({ step: 'route', n: 1, spare: true });
  goTo('vehicle');
  await go(-1);
  expect(step()).toBe('route');
  expect(window.history.state.n).toBe(0);
});
