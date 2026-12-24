/**
 * Folds away a card that covers a screen's map, on a desktop: a tab on the card's edge. The screen's root gets
 * `is-map-only` (or `is-strip-closed`) while folded: see MapToggle.css. On a phone the card is a sheet (Sheet.tsx).
 */
import { ChevronDown, ChevronLeft, ChevronRight } from './icons';
import './MapToggle.css';

export function EdgeTab({ side, open, what, onToggle }: { side: 'left' | 'right' | 'bottom'; open: boolean; what: string; onToggle: () => void }) {
  /** The way the card goes; the CSS turns it round, and shows the text, once the card has gone. */
  const Icon = { left: ChevronLeft, right: ChevronRight, bottom: ChevronDown }[side];
  const label = `${open ? 'Hide' : 'Show'} ${what}`;
  return (
    <button type="button" className={`edge-tab is-${side}`} aria-expanded={open} aria-label={label} title={label} onClick={onToggle}>
      <Icon size={18} />
      <span aria-hidden="true">Show {what}</span>
    </button>
  );
}
