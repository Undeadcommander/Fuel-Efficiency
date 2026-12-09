// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Waypoint } from '../../shared/types';

const searchAddresses = vi.fn();
vi.mock('./geocodeApi', () => ({ searchAddresses: (...a: unknown[]) => searchAddresses(...a) }));

const { AddressInput, SEARCH_DEBOUNCE_MS } = await import('./AddressInput');

const EMPTY: Waypoint = { id: 'w1', kind: 'start', label: '', lat: NaN, lng: NaN };
const RESULTS = [{ id: 'g1', label: '1600 Pennsylvania Ave NW, Washington, DC', kind: 'Address', lat: 38.8977, lng: -77.0365 }];

beforeEach(() => {
  vi.useFakeTimers();
  searchAddresses.mockReset();
  searchAddresses.mockResolvedValue(RESULTS);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount() {
  render(<AddressInput label="Start" value={EMPTY} onSelect={() => undefined} onClear={() => undefined} />);
  return screen.getByRole('combobox', { name: /start/i });
}

const flushSearch = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 50);
  });
};

describe('AddressInput suggestion list', () => {
  it('opens when results arrive while the field is focused', async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '1600 penn' } });
    await flushSearch();
    expect(input).toHaveAttribute('aria-expanded', 'true');
  });

  it('does not pop open after the field lost focus before the search returned', async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '1600 penn' } });
    fireEvent.blur(input);
    await flushSearch();
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('listbox', { hidden: true })).toHaveAttribute('hidden');
  });

  it('does not pop open after Escape dismissed it before the search returned, and reopens on the next keystroke', async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '1600 penn' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await flushSearch();
    expect(input).toHaveAttribute('aria-expanded', 'false');

    fireEvent.change(input, { target: { value: '1600 penns' } });
    await flushSearch();
    expect(input).toHaveAttribute('aria-expanded', 'true');
  });
});
