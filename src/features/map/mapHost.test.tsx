// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HeldMap, MapHost } from './mapHost';
import type { RouteMapProps } from './RouteMap';

const made = vi.fn();
vi.mock('./RouteMap', () => ({
  RouteMap: ({ ariaLabel }: RouteMapProps) => {
    useEffect(() => made(), []);
    return <div className="map">{ariaLabel}</div>;
  },
}));
const { ScreenMap } = await import('./LazyRouteMap');

const One = () => (
  <section className="one">
    <ScreenMap ariaLabel="One" />
  </section>
);
const Two = ({ label = 'Two' }) => (
  <section className="two">
    <ScreenMap ariaLabel={label} />
  </section>
);
const map = () => document.querySelector<HTMLElement>('.map');

afterEach(() => {
  cleanup();
  made.mockClear();
});

describe('MapHost', () => {
  it('hands the same map from screen to screen instead of making another', async () => {
    const { rerender } = render(<MapHost>{<One key="1" />}</MapHost>);
    await waitFor(() => expect(map()?.textContent).toBe('One'));
    const first = map()!;
    expect(first.closest('.one')).not.toBeNull();
    rerender(<MapHost>{<Two key="2" />}</MapHost>);
    expect(map()).toBe(first);
    expect(first.textContent).toBe('Two');
    expect(first.closest('.two')).not.toBeNull();
    rerender(<MapHost>{<Two key="2" label="Two, changed" />}</MapHost>);
    expect(first.textContent).toBe('Two, changed');
    // A screen that is still loading
    rerender(<MapHost>{<HeldMap key="2b" />}</MapHost>);
    expect(map()).toBe(first);
    expect(first.closest('[inert]')).not.toBeNull();
    // A screen without a map in between
    rerender(<MapHost>{<p key="3">Loading</p>}</MapHost>);
    expect(map()).toBeNull();
    rerender(<MapHost>{<One key="4" />}</MapHost>);
    expect(map()).toBe(first);
    expect(made).toHaveBeenCalledTimes(1);
  });

  it('gives a screen on its own a map of its own', async () => {
    render(<One />);
    await waitFor(() => expect(map()?.closest('.one')).not.toBeNull());
  });
});
