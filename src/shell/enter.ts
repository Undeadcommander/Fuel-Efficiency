/** New content comes in: each part fades and moves to its place, one after the other, as in the top bar's dropdowns. */
export function enter(parts: Iterable<Element> | undefined, x = 0, y = 10): void {
  if (!parts || typeof Element.prototype.animate !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  [...parts].forEach((el, i) =>
    el.animate([{ opacity: 0, translate: `${x}px ${y}px` }, {}], {
      duration: 260,
      delay: 40 + Math.min(i, 7) * 28,
      easing: 'cubic-bezier(0.2, 0.85, 0.25, 1)',
      fill: 'backwards',
    }),
  );
}
