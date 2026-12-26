/** The map's "Draw an area", which turns into "Cancel drawing": the button takes its new width as the text changes. */
import { useLayoutEffect, useRef } from 'react';
import { prefersReducedMotion } from '../map/mapEnv';

export function DrawButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const was = useRef<{ label: string; width: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current!;
    const before = was.current;
    was.current = { label, width: el.offsetWidth };
    if (!before || before.label === label || prefersReducedMotion() || !el.animate) return;
    el.animate([{ width: `${before.width}px` }, { width: `${el.offsetWidth}px` }], { duration: 360, easing: 'cubic-bezier(0.2, 0.85, 0.25, 1)' });
    el.firstElementChild!.animate([{ opacity: 0 }, {}], { duration: 260, delay: 60, fill: 'backwards' });
  }, [label]);
  return (
    <button ref={ref} type="button" className="btn float-btn" disabled={disabled} onClick={onClick}>
      <span>{label}</span>
    </button>
  );
}
