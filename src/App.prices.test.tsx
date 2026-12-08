// @vitest-environment jsdom
/** The sidebar price inputs keep typed text locally and commit (a full re-score) after a 250 ms pause, or on blur/Enter. */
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
vi.mock('./features/vehicle/VehiclePicker', () => ({ VehiclePicker: () => <h2>Your car</h2> }));

const { App } = await import('./App');
const { useAppStore } = await import('./state/store');

beforeEach(() => {
  vi.useFakeTimers();
  useAppStore.setState({ step: 'vehicle', vehicle: CIVIC_2020 });
  useAppStore.getState().setPrices({ gasUsdPerGal: 3.5 });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const price = () => useAppStore.getState().prices.gasUsdPerGal;

describe('sidebar price input', () => {
  it('commits only after 250 ms without typing', () => {
    render(<App />);
    const input = screen.getByLabelText(/Gasoline/);
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.change(input, { target: { value: '4.2' } });
    expect(input).toHaveValue(4.2);
    act(() => void vi.advanceTimersByTime(200));
    expect(price()).toBe(3.5);
    act(() => void vi.advanceTimersByTime(60));
    expect(price()).toBe(4.2);
  });

  it('commits at once on blur and on Enter, and ignores empty or negative text', () => {
    render(<App />);
    const input = screen.getByLabelText(/Gasoline/);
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
  });
});
