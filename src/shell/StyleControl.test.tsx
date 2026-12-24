// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../shared/style';
import { useAppStore } from '../state/store';
import { StyleControl } from './StyleControl';

const value = () => useAppStore.getState().style.exhilaration;
const meter = () => screen.getByRole('slider', { name: /^Driving style/ });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 20));
  useAppStore.setState({ vehicle: CIVIC_2020, style: withExhilaration(DEFAULT_STYLE, 25) });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('snaps a drag to the nearest of the five stops, and keeps the last one even when the pointer lifts before a re-render', () => {
  render(<StyleControl />);
  // One act: nothing re-renders between the events.
  act(() => {
    const at = (type: string, clientX: number) => meter().dispatchEvent(new MouseEvent(type, { bubbles: true, clientX }));
    at('pointerdown', 60);
    at('pointermove', 100);
    at('pointermove', 160);
    at('pointerup', 160);
  });
  expect(value()).toBe(75);
  expect(meter()).toHaveAttribute('aria-valuenow', '4');
  expect(meter()).toHaveAttribute('aria-valuetext', 'Spirited');
});

it('re-plans once, when the knob is let go, and not at every stop on the way', () => {
  render(<StyleControl />);
  const at = (type: string, clientX: number) => act(() => void meter().dispatchEvent(new MouseEvent(type, { bubbles: true, clientX })));
  at('pointerdown', 50);
  for (const x of [100, 150, 200]) {
    at('pointermove', x);
    act(() => vi.advanceTimersByTime(1000));
    expect(value()).toBe(25);
  }
  expect(meter()).toHaveAttribute('aria-valuetext', 'Exhilarating');
  at('pointerup', 200);
  expect(value()).toBe(100);
});

it('says what the style changes in words, without MPG or cost', () => {
  const { container } = render(<StyleControl />);
  expect(screen.getByText(/^Easygoing/)).toBeInTheDocument();
  fireEvent.keyDown(meter(), { key: 'End' });
  expect(screen.getByText(/^The fun way there/)).toBeInTheDocument();
  expect(meter()).toHaveAccessibleDescription(/^The fun way there/);
  expect(container.textContent).not.toMatch(/\d|\$|MPG/);
});

it('saves a key step shortly after, or at once when the panel closes', () => {
  const { unmount } = render(<StyleControl />);
  fireEvent.keyDown(meter(), { key: 'ArrowRight' });
  expect(meter()).toHaveAttribute('aria-valuenow', '3');
  expect(value()).toBe(25);
  act(() => vi.advanceTimersByTime(300));
  expect(value()).toBe(50);
  fireEvent.keyDown(meter(), { key: 'End' });
  unmount();
  expect(value()).toBe(100);
});

it('shows a saved value between two levels at the nearest stop', () => {
  useAppStore.setState({ style: withExhilaration(DEFAULT_STYLE, 62) });
  render(<StyleControl />);
  expect(meter()).toHaveAttribute('aria-valuetext', 'Balanced');
});
