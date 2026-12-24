/** Keeps the highlight of the three places (`.tb-nav::before` in TopBar.css) on the current one: it slides there. */
import { useLayoutEffect, type RefObject } from 'react';

export function useNavMark(nav: RefObject<HTMLElement | null>, current: string): void {
  useLayoutEffect(() => {
    const el = nav.current;
    if (!el) return;
    const place = () => {
      const on = el.querySelector<HTMLElement>('[aria-current]');
      if (!on?.offsetWidth) return;
      el.style.setProperty('--mark-x', `${on.offsetLeft}px`);
      el.style.setProperty('--mark-y', `${on.offsetTop}px`);
      el.style.setProperty('--mark-w', `${on.offsetWidth}px`);
      el.style.setProperty('--mark-h', `${on.offsetHeight}px`);
      if (el.dataset.mark) return;
      // The first time it is simply there.
      el.dataset.mark = 'placed';
      requestAnimationFrame(() => requestAnimationFrame(() => (el.dataset.mark = 'moves')));
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const seen = new ResizeObserver(place);
    seen.observe(el);
    return () => seen.disconnect();
  }, [nav, current]);
}
