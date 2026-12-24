// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { useRef, type RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../../shared/fixtures/routes';
import type { SpeedProfilePoint } from '../../shared/types';
import { roadKey } from '../map/geometry';
import { PlanSweep } from './PlanSweep';
import { ProfileChart } from './ProfileChart';
import { mixLines } from './profileMorph';

const animate = vi.fn();
beforeEach(() => {
  animate.mockClear();
  (Element.prototype as { animate?: unknown }).animate = animate;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (Element.prototype as { animate?: unknown }).animate;
  delete document.documentElement.dataset.morph;
});

const profile = (speeds: number[], hills = true): SpeedProfilePoint[] =>
  speeds.map((speedMs, i) => ({ distanceM: i * 500, speedMs, limitMs: 20, mode: i % 2 ? 'cruise' : 'accelerate', ...(hills ? { elevationM: i * 10 } : {}) }));

describe('roadKey', () => {
  it('stays the same for new traffic and changes with the road', () => {
    const [a, b] = SAMPLE_ROUTE_RESPONSE.candidates;
    expect(roadKey({ ...a, trafficDelayS: 999, trafficControls: [] } as typeof a)).toBe(roadKey(a));
    expect(roadKey(b)).not.toBe(roadKey(a));
    // A refetch hands out new ids for the same road.
    expect(roadKey({ ...a, id: 'another' } as typeof a)).toBe(roadKey(a));
    // The same slot ("eco") of another trip is another road.
    expect(roadKey({ ...a, points: a.points.slice(2) })).not.toBe(roadKey(a));
  });
});

describe('mixLines', () => {
  it('goes from one road to the next, growing hills from the floor', () => {
    const from = { speed: [10, 20], limit: [5, 5] };
    const to = { speed: [20, 40], limit: [15, 15], hills: [60, 80] };
    expect(mixLines(from, to, 0, 100)).toEqual({ speed: [10, 20], limit: [5, 5], hills: [100, 100] });
    expect(mixLines(from, to, 0.5, 100)).toEqual({ speed: [15, 30], limit: [10, 10], hills: [80, 90] });
    expect(mixLines(from, to, 1, 100)).toEqual(to);
  });
});

describe('ProfileChart', () => {
  it('moves to another road and ends on exactly its lines; a re-plan of the same road just redraws', () => {
    let now = 0;
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
    const run = (at: number) => {
      now = at;
      for (const f of frames.splice(0)) f(at);
    };
    const line = (c: HTMLElement) => c.querySelector('.speed-line')!.getAttribute('d');
    const a = profile([0, 15, 15, 0]);
    const b = profile([0, 5, 18, 9, 0]);
    const { container, rerender } = render(<ProfileChart profile={a} cues={[]} roadKey="a" />);
    rerender(<ProfileChart profile={profile([0, 14, 15, 0])} cues={[]} roadKey="a" />);
    expect(animate).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);

    rerender(<ProfileChart profile={b} cues={[]} roadKey="b" />);
    expect(container.querySelectorAll('.mode-bands-old rect').length).toBeGreaterThan(0);
    // The old band stays covered until the lines, which start a frame later, are done too.
    const covering = animate.mock.contexts.findIndex((el) => (el as Element).matches('.mode-bands-old'));
    expect(animate.mock.calls[covering][1]).toMatchObject({ fill: 'forwards' });
    run(100);
    run(300);
    const midway = line(container);
    // The road is planned again (its stop signs arrived) while the lines still move.
    const b2 = profile([0, 6, 18, 9, 0]);
    rerender(<ProfileChart profile={b2} cues={[]} roadKey="b" />);
    run(5000);
    expect(frames).toHaveLength(0);
    expect(container.querySelectorAll('.mode-bands-old rect')).toHaveLength(0);
    const fresh = render(<ProfileChart profile={b2} cues={[]} roadKey="b" />);
    expect(line(container)).toBe(line(fresh.container));
    expect(midway).not.toBe(line(container));
  });
});

describe('PlanSweep', () => {
  interface Shown {
    text: string;
    road?: string;
    headOnly?: boolean;
    open?: boolean;
  }
  let plan: object = {};
  function Screen({ text, road = 'a', headOnly = false, open = true }: Shown) {
    const root = useRef<HTMLDivElement>(null);
    const panel: RefObject<HTMLDivElement | null> = useRef(null);
    return (
      <div ref={root}>
        <PlanSweep root={root} panel={panel} plan={plan} road={road} headOnly={headOnly} open={open} />
        <div className="ws-panel" ref={panel} style={{ rowGap: '12px' }}>
          <h1 id="title">{text}</h1>
          <p role="alert">Traffic refresh failed</p>
          <input type="radio" name="r" defaultChecked />
          <div className="plan-same">Send to phone</div>
          <input aria-label="chance" />
        </div>
      </div>
    );
  }
  /** Shows a new plan. */
  const show = (view: ReturnType<typeof render>, next: Shown) => {
    plan = {};
    view.rerender(<Screen {...next} />);
    return view.container.querySelector<HTMLElement>('.plan-sweep');
  };
  let finish: Array<() => void>;
  let moves: Array<{ startTime?: number; cancel: ReturnType<typeof vi.fn> }>;
  let frames: FrameRequestCallback[];
  const nextFrame = () => frames.splice(0).forEach((f) => f(0));
  beforeEach(() => {
    finish = [];
    moves = [];
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal('cancelAnimationFrame', () => frames.splice(0));
    Object.defineProperty(document, 'timeline', { value: { currentTime: 500 }, configurable: true });
    animate.mockImplementation(() => {
      const move = { finished: new Promise<void>((r) => finish.push(r)), cancel: vi.fn(), pause: () => {} };
      moves.push(move);
      return move;
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const [top, height] = this.className === 'plan-same' ? [200, 90] : [80, 400];
      return { height, width: 300, top, bottom: top + height, left: 0, right: 300 } as DOMRect;
    });
  });
  afterEach(() => {
    animate.mockReset();
    vi.unstubAllGlobals();
    delete (document as { timeline?: unknown }).timeline;
  });

  it('uncovers the plan of another road from the top, then leaves nothing behind', async () => {
    const view = render(<Screen text="old" />);
    const sweep = show(view, { text: 'new', road: 'b' })!;
    expect(sweep).toHaveTextContent('old');
    expect(sweep).toHaveAttribute('aria-hidden', 'true');
    expect(view.container.querySelector('.ws-panel h1')).toHaveTextContent('new');
    // One part above and one below the live buttons and tabs.
    const parts = [...sweep.querySelectorAll<HTMLElement>('.plan-sweep-part')].map((p) => [p.style.top, p.style.height]);
    expect(parts).toEqual([
      ['0px', '108px'],
      ['214px', '186px'],
    ]);
    // The picture stands still: its frame goes down as far as it goes up, from start to end.
    const ways = animate.mock.calls.map(([frames]) => (frames as Array<{ transform: string }>).map((f) => parseFloat(f.transform.slice(11))));
    expect(ways).toHaveLength(4);
    for (const i of [0, 2]) {
      expect(ways[i].map((y) => -y)).toEqual(ways[i + 1]);
      expect(animate.mock.calls[i][1]).toEqual(animate.mock.calls[i + 1][1]);
    }
    // Nothing in the copy competes with the real panel.
    expect(sweep.querySelector('[id], [role], [name]')).toBeNull();
    expect(view.container.querySelector<HTMLInputElement>('[name=r]')!.checked).toBe(true);
    finish.forEach((f) => f());
    await vi.waitFor(() => expect(view.container.querySelector('.plan-sweep')).toBeNull());
  });

  it('just shows other numbers for the same road, also while another road is still being uncovered', () => {
    const view = render(<Screen text="a" />);
    expect(show(view, { text: 'a, less traffic' })).toBeNull();
    const sweep = show(view, { text: 'b', road: 'b' });
    expect(sweep).not.toBeNull();
    expect(show(view, { text: 'b, with lights', road: 'b' })).toBe(sweep);
  });

  it('starts over for the next pick, from what is on screen', () => {
    const view = render(<Screen text="a" />);
    show(view, { text: 'b', road: 'b' });
    const sweep = show(view, { text: 'c', road: 'c' });
    expect(view.container.querySelectorAll('.plan-sweep')).toHaveLength(1);
    expect(sweep).toHaveTextContent('b');
  });

  it('starts all at once when the new plan is on screen, or not at all if it was stopped before', () => {
    const view = render(<Screen text="a" />);
    show(view, { text: 'b', road: 'b' });
    nextFrame();
    expect(moves.some((m) => 'startTime' in m)).toBe(false);
    nextFrame();
    expect(moves.map((m) => m.startTime)).toEqual([500, 500, 500, 500]);

    moves = [];
    show(view, { text: 'c', road: 'c' });
    nextFrame();
    fireEvent.pointerDown(view.container.querySelector('.ws-panel')!);
    nextFrame();
    expect(moves).toHaveLength(4);
    for (const m of moves) {
      expect(m.cancel).toHaveBeenCalled();
      expect(m.startTime).toBeUndefined();
    }
  });

  it('does not keep the old plan in a tab that is hidden before it starts', () => {
    const view = render(<Screen text="a" />);
    expect(show(view, { text: 'b', road: 'b' })).not.toBeNull();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(view.container.querySelector('.plan-sweep')).toBeNull();
    hidden.mockRestore();
  });

  it('ends at the tabs over tips that are the same for every road', () => {
    const view = render(<Screen text="a" headOnly />);
    expect(show(view, { text: 'b', road: 'b', headOnly: true })!.querySelectorAll('.plan-sweep-part')).toHaveLength(1);
  });

  it('skips the sweep when folded, including while the panel is still sliding away', () => {
    const view = render(<Screen text="a" />);
    expect(show(view, { text: 'b', road: 'b', open: false })).toBeNull();
    expect(show(view, { text: 'c', road: 'c', open: false })).toBeNull();
    expect(animate).not.toHaveBeenCalled();
  });

  it('gives way to a finger, to folding the panel, and to a field in use', () => {
    const view = render(<Screen text="a" />);
    expect(show(view, { text: 'b', road: 'b' })).not.toBeNull();
    fireEvent.pointerDown(view.container.querySelector('.ws-panel')!);
    expect(view.container.querySelector('.plan-sweep')).toBeNull();
    expect(show(view, { text: 'c', road: 'c' })).not.toBeNull();
    view.rerender(<Screen text="c" road="c" open={false} />);
    expect(view.container.querySelector('.plan-sweep')).toBeNull();
    view.rerender(<Screen text="c" road="c" />);
    view.container.querySelector<HTMLElement>('.ws-panel [aria-label=chance]')!.focus();
    expect(show(view, { text: 'd', road: 'd' })).toBeNull();
  });
});
