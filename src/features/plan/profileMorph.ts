/**
 * Animates the strip under the map when another road is shown: the speed line, the limit and the hills change shape
 * into the new road's, and the "what to do" band and cue ticks sweep across. Draws straight to the SVG (no React
 * render per frame) and always ends on exactly what React rendered.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { prefersReducedMotion } from '../map/mapEnv';

const DURATION_MS = 900;
/** Points per line while it moves: about one every other pixel on a wide screen. */
const COLUMNS = 480;

/** What the chart draws, as far as the animation needs it. */
export interface MorphGeo {
  speedPath: string;
  limitPath: string;
  elevArea: string;
  /** Left edge and width of the plot, and the y of its floor. */
  left: number;
  plotW: number;
  base: number;
  stripY: number;
  stripH: number;
  bands: ReadonlyArray<{ x0: number; x1: number; color: string }>;
  /** Heights (y) at `n` evenly spaced columns; undefined where the road has no such data. */
  sample: (n: number) => Lines;
}

export interface Lines {
  speed: number[];
  limit?: number[];
  hills?: number[];
}

const mix = (from: readonly number[] | undefined, to: readonly number[], t: number, floor: number) =>
  to.map((y, i) => {
    const a = from?.[i] ?? floor;
    return a + (y - a) * t;
  });

/** The lines `t` (0 to 1) of the way from one road to the next; hills the old road lacked grow out of the floor. */
export function mixLines(from: Lines, to: Lines, t: number, floor: number): Lines {
  return {
    speed: mix(from.speed, to.speed, t, floor),
    // Without a limit to start from, the new one is simply there.
    limit: to.limit && (from.limit ? mix(from.limit, to.limit, t, floor) : to.limit),
    hills: to.hills && mix(from.hills, to.hills, t, floor),
  };
}

const path = (ys: readonly number[], g: MorphGeo) =>
  ys.map((y, i) => `${i ? 'L' : 'M'}${(g.left + (i / (ys.length - 1)) * g.plotW).toFixed(1)},${y.toFixed(1)}`).join('');

function draw(svg: SVGSVGElement, g: MorphGeo, l?: Lines) {
  const set = (cls: string, d: string) => svg.querySelector(cls)?.setAttribute('d', d);
  set('.speed-line', l ? path(l.speed, g) : g.speedPath);
  if (!l || l.limit) set('.limit-line', l?.limit ? path(l.limit, g) : g.limitPath);
  if (!l || l.hills) set('.elev-area', l?.hills ? `${path(l.hills, g)}V${g.base}H${g.left}Z` : g.elevArea);
}

/** The new band and ticks are uncovered from the left while the old band is covered. */
function sweep(svg: SVGSVGElement, old: MorphGeo) {
  const opts = { duration: DURATION_MS, easing: 'cubic-bezier(0.65, 0, 0.35, 1)' };
  for (const el of svg.querySelectorAll('.mode-bands, .cue-ticks')) {
    el.animate([{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], opts);
  }
  for (const el of [svg.querySelector('.chart-axes'), svg.closest('.profile-chart')?.querySelector('.profile-head')]) {
    el?.animate([{ opacity: 0 }, { opacity: 1 }], opts);
  }
  // React keeps this group empty; the old band lives in it only while it is being covered.
  const under = svg.querySelector('.mode-bands-old');
  if (!under) return;
  under.replaceChildren(
    ...old.bands.map((b) => {
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      for (const [k, v] of [['x', b.x0], ['y', old.stripY], ['width', Math.max(1, b.x1 - b.x0)], ['height', old.stripH]] as const) r.setAttribute(k, String(v));
      r.style.fill = b.color;
      return r;
    }),
  );
  // Stays covered until the group is emptied, which the lines do when they finish (a frame or more later).
  under.animate([{ clipPath: 'inset(0 0 0 0)' }, { clipPath: 'inset(0 0 0 100%)' }], { ...opts, fill: 'forwards' });
}

/** `key` names the road shown; a re-plan of the same road just redraws. */
export function useProfileMorph(svgRef: RefObject<SVGSVGElement | null>, geo: MorphGeo | undefined, key: string | undefined): void {
  const state = useRef<{ key?: string; geo?: MorphGeo; shown?: Lines; run?: { from: Lines; to: Lines; start?: number; frame: number } }>({});
  useLayoutEffect(() => {
    const s = state.current;
    const svg = svgRef.current;
    const old = s.geo;
    const swapped = s.key !== undefined && key !== undefined && s.key !== key;
    s.key = key;
    s.geo = geo;
    if (!svg || !geo) {
      if (s.run) cancelAnimationFrame(s.run.frame);
      s.run = s.shown = undefined;
      return;
    }
    const to = geo.sample(COLUMNS);
    const canMove = typeof svg.animate === 'function' && !prefersReducedMotion();
    // The hills can arrive after the road itself: they grow in then.
    const hillsCame = Boolean(s.shown && !s.shown.hills && to.hills);
    if (canMove && s.shown && old && (swapped || (hillsCame && !s.run))) {
      if (s.run) cancelAnimationFrame(s.run.frame);
      if (swapped) sweep(svg, old);
      const run: NonNullable<typeof s.run> = { from: s.shown, to, frame: 0 };
      const step = () => {
        // Timed from the first frame, so a slow first render doesn't eat the start. (Not the frame's own timestamp:
        // it can run behind this clock.)
        const now = performance.now();
        run.start ??= now;
        const t = Math.min(1, (now - run.start) / DURATION_MS);
        const g = s.geo!;
        if (t >= 1) {
          s.run = undefined;
          s.shown = run.to;
          draw(svg, g);
          svg.querySelector('.mode-bands-old')?.replaceChildren();
          return;
        }
        s.shown = mixLines(run.from, run.to, t < 0.5 ? 4 * t ** 3 : 1 - 4 * (1 - t) ** 3, g.base);
        draw(svg, g, s.shown);
        run.frame = requestAnimationFrame(step);
      };
      s.run = run;
      draw(svg, geo, mixLines(run.from, to, 0, geo.base));
      run.frame = requestAnimationFrame(step);
    } else if (s.run) {
      // Re-planned while moving (stop signs arrived): keep moving, toward the new shape.
      s.run.to = to;
      if (s.shown) draw(svg, geo, mixLines(s.shown, to, 0, geo.base));
    } else s.shown = to;
  }, [svgRef, geo, key]);
  useEffect(
    () => () => {
      const { run } = state.current;
      if (run) cancelAnimationFrame(run.frame);
      state.current = {};
    },
    [],
  );
}
