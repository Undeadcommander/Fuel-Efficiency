// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import type { CueKind, DrivingCue } from '../../shared/types';
import { CueTimeline } from './CueTimeline';

const cue = (id: string, kind: CueKind, at: number): DrivingCue => ({
  id,
  kind,
  atDistanceM: at,
  lat: 37.4,
  lng: -122.1,
  title: `Cue ${id}`,
  detail: `Detail ${id}`,
});

const CUES = [cue('c1', 'cruise', 100), cue('c2', 'coast', 300), cue('c3', 'brake', 500), cue('c4', 'cruise', 700)];

function Wrapper({ initial = 'c1' }: { initial?: string }) {
  const [active, setActive] = useState<string | undefined>(initial);
  return <CueTimeline cues={CUES} vehicle={CIVIC_2020} activeCueId={active} onSelect={setActive} signals={DEFAULT_SIGNAL_SETTINGS} />;
}

const btn = (id: string) => document.querySelector<HTMLButtonElement>(`[data-cue-id="${id}"]`)!;
const current = () => document.querySelector('[aria-current="true"]')?.getAttribute('data-cue-id');

beforeAll(() => {
  const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
  if (!css) (globalThis as unknown as { CSS: object }).CSS = { escape: (s: string) => s };
  else if (!css.escape) css.escape = (s: string) => s;
});
afterEach(cleanup);

describe('CueTimeline arrow-key navigation', () => {
  it('moves selection and focus down and up by one cue', () => {
    render(<Wrapper />);
    btn('c1').focus();
    fireEvent.keyDown(btn('c1'), { key: 'ArrowDown' });
    expect(current()).toBe('c2');
    expect(document.activeElement).toBe(btn('c2'));
    fireEvent.keyDown(btn('c2'), { key: 'ArrowDown' });
    expect(current()).toBe('c3');
    fireEvent.keyDown(btn('c3'), { key: 'ArrowUp' });
    expect(current()).toBe('c2');
    expect(document.activeElement).toBe(btn('c2'));
  });

  it('stays put and prevents default at the ends', () => {
    render(<Wrapper />);
    expect(fireEvent.keyDown(btn('c1'), { key: 'ArrowUp' })).toBe(false);
    expect(current()).toBe('c1');
    cleanup();
    render(<Wrapper initial="c4" />);
    expect(fireEvent.keyDown(btn('c4'), { key: 'ArrowDown' })).toBe(false);
    expect(current()).toBe('c4');
  });

  it('skips cues hidden by a kind filter', () => {
    render(<Wrapper />);
    fireEvent.click(screen.getByRole('button', { name: /^Coast/ }));
    fireEvent.keyDown(btn('c1'), { key: 'ArrowDown' });
    expect(current()).toBe('c3');
  });

  it('ignores arrows with a modifier key', () => {
    render(<Wrapper />);
    expect(fireEvent.keyDown(btn('c1'), { key: 'ArrowDown', shiftKey: true })).toBe(true);
    expect(current()).toBe('c1');
  });
});
