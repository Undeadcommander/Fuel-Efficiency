// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SAMPLE_ECO_ROUTE } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import type { DrivingCue } from '../../shared/types';
import { CueTimeline } from './CueTimeline';

const makeCues = (n: number): DrivingCue[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `c${i}`,
    kind: 'cruise' as const,
    atDistanceM: i * 50,
    lat: 37.4,
    lng: -122.1,
    title: `Cue ${i}`,
    detail: `Detail ${i}`,
  }));

const rendered = () => document.querySelectorAll('[data-cue-id]').length;

beforeAll(() => {
  const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
  if (!css) (globalThis as unknown as { CSS: object }).CSS = { escape: (s: string) => s };
  else if (!css.escape) css.escape = (s: string) => s;
});
afterEach(cleanup);

describe('CueTimeline expanded window', () => {
  const ui = (cues: DrivingCue[], routeId: string, lengthM = SAMPLE_ECO_ROUTE.lengthM) => (
    <CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} signals={DEFAULT_SIGNAL_SETTINGS} route={{ ...SAMPLE_ECO_ROUTE, id: routeId, lengthM }} />
  );

  it('keeps the expanded page count when the same route is re-planned (new cues array)', () => {
    const { rerender } = render(ui(makeCues(350), 'r1'));
    const first = rendered();
    fireEvent.click(screen.getByRole('button', { name: /show more cues/i }));
    const expanded = rendered();
    expect(expanded).toBeGreaterThan(first);
    rerender(ui(makeCues(350), 'r1'));
    expect(rendered()).toBe(expanded);
  });

  it('keeps it when a traffic refresh gives the same road another id', () => {
    const { rerender } = render(ui(makeCues(350), 'r1'));
    fireEvent.click(screen.getByRole('button', { name: /show more cues/i }));
    const expanded = rendered();
    rerender(ui(makeCues(350), 'r2'));
    expect(rendered()).toBe(expanded);
  });

  it('starts over at the first page for a different route', () => {
    const { rerender } = render(ui(makeCues(350), 'r1'));
    const first = rendered();
    fireEvent.click(screen.getByRole('button', { name: /show more cues/i }));
    rerender(ui(makeCues(350), 'r2', SAMPLE_ECO_ROUTE.lengthM + 900));
    expect(rendered()).toBe(first);
  });
});
