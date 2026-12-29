// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Waypoint } from '../../shared/types';

const searchAddresses = vi.fn();
vi.mock('./geocodeApi', () => ({ searchAddresses: (...a: unknown[]) => searchAddresses(...a) }));

const { recentPlaces, rememberPlace } = await import('./recentPlaces');
const { AddressInput, SEARCH_DEBOUNCE_MS } = await import('./AddressInput');

const EMPTY: Waypoint = { id: 'w1', kind: 'start', label: '', lat: NaN, lng: NaN };
const RESULTS = [{ id: 'g1', label: '1600 Pennsylvania Ave NW, Washington, DC', kind: 'Address', lat: 38.8977, lng: -77.0365 }];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  searchAddresses.mockReset();
  searchAddresses.mockResolvedValue(RESULTS);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount(onSelect: (r: unknown) => void = () => undefined) {
  render(<AddressInput label="Start" value={EMPTY} onSelect={onSelect} onClear={() => undefined} />);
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

  it('skips scrollIntoView for six destination suggestions at landscape-phone widths (932x430, 850x430) and keeps desktop scrolling at 1200x600', async () => {
    const sixResults = Array.from({ length: 6 }, (_, i) => ({
      id: `g${i}`,
      label: `10${i} Main St, San Francisco, CA`,
      kind: 'Address',
      lat: 37.77 + i * 0.01,
      lng: -122.41 - i * 0.01,
    }));
    searchAddresses.mockResolvedValue(sixResults);

    const evalMedia = (query: string, w: number, h: number) =>
      query.split(',').some((branch) =>
        branch.split(/\band\b/i).every((clause) => {
          const mw = clause.match(/max-width:\s*(\d+)px/i);
          if (mw) return w <= Number(mw[1]);
          const mh = clause.match(/max-height:\s*(\d+)px/i);
          if (mh) return h <= Number(mh[1]);
          return false;
        }),
      );

    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute('role') ?? this.tagName);
    };
    const origMatchMedia = window.matchMedia;
    const destEmpty: Waypoint = { id: 'w2', kind: 'end', label: '', lat: NaN, lng: NaN };
    try {
      for (const [w, h, shouldScroll] of [
        [932, 430, false],
        [850, 430, false],
        [1200, 600, true],
      ] as const) {
        scrolled.length = 0;
        vi.stubGlobal('matchMedia', (q: string) => ({ matches: evalMedia(q, w, h) }));
        render(<AddressInput label="Destination" value={destEmpty} onSelect={() => undefined} onClear={() => undefined} />);
        const input = screen.getByRole('combobox', { name: /destination/i });
        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: 'main st' } });
        await flushSearch();
        expect(screen.getAllByRole('option')).toHaveLength(6);
        expect(scrolled).toEqual(shouldScroll ? ['listbox'] : []);
        cleanup();
      }
    } finally {
      window.matchMedia = origMatchMedia;
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });
});

describe('recent places', () => {
  const HOME = { id: 'h', label: '12 Penn St, Newark, DE', kind: 'Address', lat: 39.68, lng: -75.75 };
  const WORK = { id: 'w', label: 'Union Station, Baltimore, MD', kind: 'POI', lat: 39.3, lng: -76.6 };
  const labels = () => screen.queryAllByRole('option').map((o) => o.textContent);
  beforeEach(() => {
    rememberPlace(WORK);
    rememberPlace(HOME);
  });

  it('are there when an empty field is opened, the last one first, and can be cleared with the keyboard', () => {
    const input = mount();
    fireEvent.focus(input);
    expect(labels()).toEqual(['12 Penn St, Newark, DEAddress', 'Union Station, Baltimore, MDPOI', 'Clear recent places']);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(recentPlaces()).toEqual([]);
  });

  it('match while typing, before any search, and stay on top of what is found', async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'penn' } });
    expect(labels()).toEqual(['12 Penn St, Newark, DEAddress']);
    expect(searchAddresses).not.toHaveBeenCalled();
    await flushSearch();
    expect(labels()).toEqual(['12 Penn St, Newark, DEAddress', '1600 Pennsylvania Ave NW, Washington, DCAddress']);
  });

  it('are not taken by Enter until chosen or the search is done', async () => {
    const onSelect = vi.fn();
    const input = mount(onSelect);
    fireEvent.change(input, { target: { value: 'penn' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(HOME);
  });

  it('are scrolled to by the arrow keys', () => {
    const seen: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      seen.push(this.textContent ?? '');
    };
    try {
      const input = mount();
      fireEvent.focus(input);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(seen.at(-1)).toBe('Clear recent places'); // (before that the list itself, as it opened)
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('are not picked by a list that opens under a pointer at rest', () => {
    const onSelect = vi.fn();
    const input = mount(onSelect);
    fireEvent.focus(input);
    fireEvent.mouseEnter(screen.getAllByRole('option')[1]!);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.mouseMove(screen.getAllByRole('option')[1]!);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(WORK);
  });

  it('keep the last results up while the next search runs', async () => {
    const input = mount();
    fireEvent.change(input, { target: { value: '1600' } });
    await flushSearch();
    fireEvent.change(input, { target: { value: '1600 p' } });
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(labels()).toHaveLength(1);
  });

  it('survive broken storage and hold each place once, eight at most', () => {
    for (let i = 0; i < 10; i++) rememberPlace({ ...HOME, id: `x${i}`, label: `Place ${i}`, lat: 30 + i });
    rememberPlace({ ...HOME, id: 'other', label: 'Place 9', lat: 39 });
    expect(recentPlaces()).toHaveLength(8);
    localStorage.setItem('throttle-coach.recent-places.v1', '{oops');
    expect(recentPlaces()).toEqual([]);
  });
});
