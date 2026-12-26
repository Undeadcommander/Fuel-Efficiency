/**
 * A list that unrolls out of its button and folds back into it, with the timing of the top bar's dropdowns
 * (useTabMotion.ts): it stretches down and widens to its full size while its rows come up one after the other; closing, the
 * rows go from the last to the first and it folds up behind them. Its real size changes, so its border, corners and shadow
 * are there all the way.
 */
const CLOSE_MS = 260;

const running = new WeakMap<HTMLElement, Animation[]>();

/** `from`: the width of the button. `up`: the list is above it. `done`: after it has gone. */
export function unroll(list: HTMLElement, open: boolean, from: number, up: boolean, done?: () => void): void {
  if (typeof list.animate !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return done?.();
  const size = (width: number, height: number, pad: string): Keyframe => ({ width: `${width}px`, height: `${height}px`, paddingBlock: pad });
  const old = running.get(list);
  const rows = [...list.children] as HTMLElement[];
  // Turned around on the way: from where it is. (The first is the list's own; its rows take a little longer.)
  const turned = old?.[0]?.playState === 'running';
  const style = getComputedStyle(list);
  const at = size(list.offsetWidth, list.offsetHeight, style.paddingTop);
  const seen = turned ? rows.map((r) => getComputedStyle(r).opacity) : [];
  old?.forEach((a) => a.cancel());
  list.classList.remove('is-moving');
  const w = list.offsetWidth;
  const h = list.offsetHeight;
  const pad = getComputedStyle(list).paddingTop;
  const full = size(w, h, pad);
  const none = size(from, 0, '0px');
  list.style.setProperty('--row-w', `${rows[0]?.offsetWidth ?? w}px`);
  list.classList.add('is-moving');
  const now: Animation[] = [];
  running.set(list, now);
  const own = list.animate(
    open
      ? turned
        ? [at, full]
        : [none, { ...size(from + (w - from) * 0.35, h * 0.5, pad), offset: 0.3 }, full]
      : [turned ? at : full, none],
    open
      ? { duration: 400, easing: 'cubic-bezier(0.3, 0.7, 0.2, 1)' }
      : { duration: CLOSE_MS, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' },
  );
  now.push(own);
  own.onfinish = () => {
    done?.();
    list.classList.remove('is-moving');
    if (!open) now.forEach((a) => a.cancel());
  };
  const last = Math.min(rows.length - 1, 7);
  rows.forEach((row, i) => {
    const away = { opacity: 0, transform: `translateY(${up ? -10 : 10}px)` };
    now.push(
      open
        ? row.animate([turned ? { opacity: seen[i] } : away, { opacity: 1, transform: 'none' }], {
            duration: 260,
            delay: turned ? 0 : 70 + Math.min(i, 7) * 28,
            easing: 'cubic-bezier(0.2, 0.85, 0.25, 1)',
            fill: 'backwards',
          })
        : row.animate([{ opacity: turned ? seen[i] : 1 }, { opacity: 0 }], {
            duration: 120,
            delay: ((up ? Math.min(i, 7) : last - Math.min(i, 7)) / Math.max(1, last)) * 90,
            easing: 'ease-out',
            fill: 'both',
          }),
    );
  });
}
