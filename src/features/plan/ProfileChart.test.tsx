// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeedProfilePoint } from '../../shared/types';
import { ProfileChart } from './ProfileChart';

const profile: SpeedProfilePoint[] = Array.from({ length: 50 }, (_, i) => ({ distanceM: i * 100, speedMs: 20, limitMs: 22, elevationM: i, mode: 'cruise' }));

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 480, height: 200, x: 0, y: 0, left: 0, top: 0, right: 480, bottom: 200, toJSON: () => ({}) });
  vi.stubGlobal('requestAnimationFrame', undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ProfileChart', () => {
  it('announces values while stepping with the keys, never while following a pointer', () => {
    render(<ProfileChart profile={profile} cues={[]} />);
    const chart = screen.getByRole('img', { name: /Planned speed/ });
    vi.spyOn(chart, 'getBoundingClientRect').mockReturnValue({ width: 480, height: 200, x: 0, y: 0, left: 0, top: 0, right: 480, bottom: 200, toJSON: () => ({}) });
    fireEvent.pointerMove(chart, { clientX: 240 });
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.pointerMove(chart, { clientX: 250 });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('fits its space even when the profile arrives after the first render', () => {
    const { rerender } = render(<ProfileChart profile={[]} cues={[]} />);
    rerender(<ProfileChart profile={profile} cues={[]} />);
    expect(screen.getByRole('img', { name: /Planned speed/ })).toHaveAttribute('width', '480');
  });
});
