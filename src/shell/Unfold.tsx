/** A part of a panel that unfolds in place and folds away again, pushing what is below it. */
import { useRef, type ReactNode } from 'react';
import { useExit } from './useExit';
import './Unfold.css';

/** As long as the animations in Unfold.css. */
export const FOLD_MS = 260;

export function Unfold({ open, children }: { open: boolean; children: ReactNode }) {
  const { shown, leaving } = useExit(open || undefined, FOLD_MS);
  /** There from the start: nothing to show unfolding. */
  const still = useRef(open);
  if (!open) still.current = false;
  if (!shown || (leaving && typeof Element.prototype.animate !== 'function')) return null;
  return (
    <div className={`unfold ${leaving ? 'is-leaving' : still.current ? 'is-still' : ''}`} inert={leaving}>
      <div>{children}</div>
    </div>
  );
}
