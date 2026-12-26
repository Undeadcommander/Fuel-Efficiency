/**
 * The scrollbar of a floating card: a slim thumb over the card's edge, there only while there is more to see. Unlike the
 * browser's own bar it takes no width, so the content is as wide with it as without. The card itself scrolls as always
 * (wheel, touch, keys); this only shows where it is and can be dragged. Goes first inside the card that scrolls.
 */
import { useLayoutEffect, useRef, type PointerEvent } from 'react';
import './ScrollThumb.css';

/** From the card's rounded corners, px. */
const END = 14;
const MIN_THUMB = 36;
/** Rows on their way in reach up to 10px past a card that will not scroll at all (rise.css, useTabMotion.ts). */
const SLACK = 12;

export function ScrollThumb() {
  const rail = useRef<HTMLDivElement>(null);
  /** How far the content and the thumb can go. */
  const range = useRef({ content: 0, thumb: 0 });
  const drag = useRef<{ y: number; top: number } | undefined>(undefined);

  useLayoutEffect(() => {
    const el = rail.current;
    const card = el?.parentElement;
    if (!el || !card || typeof ResizeObserver === 'undefined') return;
    const thumb = el.firstElementChild as HTMLElement;
    const place = () => {
      const { content, thumb: room } = range.current;
      if (content > 0) thumb.style.transform = `translateY(${END + (card.scrollTop / content) * room}px)`;
    };
    // Only from the observer, which runs once the browser has laid the page out: measuring sooner makes it do so twice.
    const measure = () => {
      // Out of the way first: when the content got shorter, the thumb itself would keep the card scrollable.
      el.hidden = true;
      const view = card.clientHeight;
      const all = card.scrollHeight;
      const track = view - 2 * END;
      const size = Math.max(MIN_THUMB, (track * view) / all);
      const more = all - view > SLACK && track > size;
      range.current = more ? { content: all - view, thumb: track - size } : { content: 0, thumb: 0 };
      if (!more) return;
      el.hidden = false;
      thumb.style.height = `${size}px`;
      place();
    };
    const sizes = new ResizeObserver(measure);
    const watch = () => {
      sizes.disconnect();
      sizes.observe(card);
      for (const child of card.children) if (child !== el) sizes.observe(child);
    };
    // Another view in the card: other children to watch.
    const children = new MutationObserver(watch);
    children.observe(card, { childList: true });
    card.addEventListener('scroll', place, { passive: true });
    watch();
    return () => {
      sizes.disconnect();
      children.disconnect();
      card.removeEventListener('scroll', place);
    };
  }, []);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { y: e.clientY, top: rail.current!.parentElement!.scrollTop };
  };
  const onPointerMove = (e: PointerEvent) => {
    const { content, thumb } = range.current;
    if (drag.current && thumb > 0) rail.current!.parentElement!.scrollTop = drag.current.top + ((e.clientY - drag.current.y) / thumb) * content;
  };
  const end = () => {
    drag.current = undefined;
  };

  return (
    <div className="scroll-rail" ref={rail} aria-hidden hidden>
      <div className="scroll-thumb" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={end} onPointerCancel={end} />
    </div>
  );
}
