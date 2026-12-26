// @vitest-environment jsdom
/** The Car dropdown's price inputs keep typed text locally and commit (a full re-score) after a 250 ms pause, or on blur/Enter. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CIVIC_2020 } from './shared/fixtures/vehicles';

vi.mock('./api/client', () => ({
  api: {
    health: () => new Promise(() => {}),
    years: () => new Promise(() => {}),
    makes: () => new Promise(() => {}),
  },
  getHealth: () => new Promise(() => {}),
}));
vi.mock('./features/route/useLocationGate', () => ({ prewarmLocation: () => undefined }));
vi.mock('./features/vehicle/CarPage', () => ({ CarPage: () => <h1>Your car</h1> }));

const { App } = await import('./App');
const { useAppStore } = await import('./state/store');
const { LEAVE_MS } = await import('./shell/useTabMotion');
// Loaded, as it is once the button was hovered.
const { BarDropdown, CarPanel } = await import('./lazyScreens');
await Promise.all([BarDropdown.preload(), CarPanel.preload()]);

beforeEach(() => {
  vi.useFakeTimers();
  useAppStore.setState({ step: 'vehicle', vehicle: CIVIC_2020 });
  useAppStore.getState().setPrices({ gasUsdPerGal: 3.5 });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const openPrice = () => {
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /^Car/ }));
  return screen.getByLabelText(/Gasoline/);
};
const price = () => useAppStore.getState().prices.gasUsdPerGal;

describe('price input in the Car dropdown', () => {
  it('commits only after 250 ms without typing', () => {
    const input = openPrice();
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.change(input, { target: { value: '4.2' } });
    expect(input).toHaveValue(4.2);
    act(() => void vi.advanceTimersByTime(200));
    expect(price()).toBe(3.5);
    act(() => void vi.advanceTimersByTime(60));
    expect(price()).toBe(4.2);
  });

  it('keeps a price typed just before the popover is closed', () => {
    const input = openPrice();
    fireEvent.change(input, { target: { value: '4.75' } });
    fireEvent.pointerDown(document.body);
    act(() => void vi.advanceTimersByTime(LEAVE_MS)); // the closing animation
    expect(screen.queryByLabelText(/Gasoline/)).toBeNull();
    expect(price()).toBe(4.75);
  });

  it('commits at once on blur and on Enter, and ignores empty or negative text', () => {
    const input = openPrice();
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.blur(input);
    expect(price()).toBe(5);
    fireEvent.change(input, { target: { value: '6.1' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(price()).toBe(6.1);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    act(() => void vi.advanceTimersByTime(500));
    expect(price()).toBe(6.1);
    expect(input).toHaveValue(6.1); // shows the price still in use
    fireEvent.change(input, { target: { value: '-2' } });
    fireEvent.blur(input);
    expect(price()).toBe(6.1);
    expect(input).toHaveValue(6.1);
  });

  it('drops half-typed text when a newer price arrives (account sync)', () => {
    const input = openPrice();
    fireEvent.change(input, { target: { value: '4' } });
    act(() => useAppStore.getState().setPrices({ gasUsdPerGal: 3.9 }));
    expect(input).toHaveValue(3.9);
    act(() => void vi.advanceTimersByTime(500));
    expect(price()).toBe(3.9);
    fireEvent.pointerDown(document.body);
    expect(price()).toBe(3.9);
  });

  it('never saves a gas price as the diesel price when the car changes', () => {
    const input = openPrice();
    const diesel = useAppStore.getState().prices.dieselUsdPerGal;
    fireEvent.change(input, { target: { value: '4.4' } });
    act(() => useAppStore.setState({ vehicle: { ...CIVIC_2020, fuel: { ...CIVIC_2020.fuel, kind: 'diesel' } } }));
    expect(screen.getByLabelText(/Diesel/)).toHaveValue(diesel);
    act(() => void vi.advanceTimersByTime(500));
    expect(useAppStore.getState().prices.dieselUsdPerGal).toBe(diesel);
    expect(price()).toBe(4.4);
  });
});
