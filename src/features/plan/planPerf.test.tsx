// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DrivingCue, SpeedProfilePoint } from '../../shared/types';
import { PrintOnly } from './PrintOnly';
import { ProfileChart } from './ProfileChart';

afterEach(() => cleanup());

describe('PrintOnly', () => {
  it('mounts the cue sheet only while printing', () => {
    render(
      <PrintOnly>
        <p>cue sheet</p>
      </PrintOnly>,
    );
    expect(screen.queryByText('cue sheet')).toBeNull();
    // beforeprint renders synchronously, before the print layout is made.
    act(() => {
      window.dispatchEvent(new Event('beforeprint'));
    });
    expect(screen.getByText('cue sheet')).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new Event('afterprint'));
    });
    expect(screen.queryByText('cue sheet')).toBeNull();
  });
});

describe('ProfileChart cue ticks', () => {
  const profile: SpeedProfilePoint[] = Array.from({ length: 101 }, (_, i) => ({ distanceM: i * 100, speedMs: 15, mode: 'cruise' }));
  const cues: DrivingCue[] = Array.from({ length: 300 }, (_, i) => ({
    id: `c${i}`,
    kind: i % 2 ? 'coast' : 'brake',
    atDistanceM: i * 33,
    lat: 0,
    lng: 0,
    title: `Cue ${i}`,
    detail: '',
  }));

  it('draws one path per cue kind (not one element per cue) and picks the nearest tick on click', () => {
    const onCueClick = vi.fn();
    const { container } = render(<ProfileChart profile={profile} cues={cues} activeCueId="c10" onCueClick={onCueClick} />);
    expect(container.querySelectorAll('.cue-tick-marks')).toHaveLength(2);
    expect(container.querySelectorAll('.cue-tick-active')).toHaveLength(1);

    const hit = container.querySelector('.cue-tick-hit') as SVGRectElement;
    // Rendered at half size on screen: the hit area is the plot plus 6 px (SVG units) each side.
    const hitW = Number(hit.getAttribute('width'));
    const plotW = hitW - 12;
    const shown = hitW / 2;
    hit.getBoundingClientRect = () => ({ left: 100, width: shown, top: 0, height: 9, right: 100 + shown, bottom: 9, x: 100, y: 0, toJSON: () => ({}) });
    // Half way along the plot = 5,000 m: the nearest cue is c152 (5,016 m).
    fireEvent.click(hit, { clientX: 100 + (6 + plotW / 2) / 2 });
    expect(onCueClick).toHaveBeenLastCalledWith('c152');
    // The last tick (9,867 m), clicked right at its position.
    fireEvent.click(hit, { clientX: 100 + (6 + (9867 / 10000) * plotW) / 2 });
    expect(onCueClick).toHaveBeenLastCalledWith('c299');
    // Far from any tick past the end: ignored.
    onCueClick.mockClear();
    fireEvent.click(hit, { clientX: 100 + shown });
    expect(onCueClick).not.toHaveBeenCalled();
  });
});
