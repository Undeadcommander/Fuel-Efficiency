/**
 * The top bar's open dropdown, on wide screens. Apart from TopBar.tsx: the start screen's bar has none, so its first
 * download goes without this. It stays in the page until it has folded away.
 */
import { useImperativeHandle, type ReactNode, type Ref, type RefObject } from 'react';
import './BarDropdown.css';
import { useExit } from './useExit';
import { LEAVE_MS, useTabMotion } from './useTabMotion';

export interface BarDropdownHandle {
  beforeSwitch: () => void;
}

export function BarDropdown<T extends string>({
  open,
  id,
  wrap,
  trigger,
  handle,
  children,
}: {
  open: T | undefined;
  id: string;
  /** What it is placed in, with the bar. */
  wrap: RefObject<HTMLDivElement | null>;
  /** The button it belongs to. */
  trigger: RefObject<HTMLElement | null>;
  handle: Ref<BarDropdownHandle>;
  children: (part: T) => ReactNode;
}) {
  const { shown, leaving } = useExit(open, LEAVE_MS);
  const { card, shape, neck, beforeSwitch } = useTabMotion(shown, leaving, wrap, trigger);
  useImperativeHandle(handle, () => ({ beforeSwitch }), [beforeSwitch]);
  if (!shown) return null;
  return (
    <>
      <i className="tb-shape" ref={shape} aria-hidden />
      <i className="tb-neck" ref={neck} aria-hidden />
      <div key={shown} className={`tb-popover is-${shown} ${leaving ? 'is-closing' : ''}`} id={id} ref={card} inert={leaving}>
        {children(shown)}
      </div>
    </>
  );
}
