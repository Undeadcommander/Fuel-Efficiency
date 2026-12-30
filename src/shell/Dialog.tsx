/** Modal dialog: scrim, Escape, Back and outside press to close, focus kept inside and given back afterwards. */
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useBackCloses } from './backCloses';
import './Dialog.css';

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';

/** `full`: covers the whole screen on a phone, where dialogs otherwise come up from the bottom. */
export function Dialog({ title, intro, full, onClose, children }: { title: string; intro?: ReactNode; full?: boolean; onClose: () => void; children: ReactNode }) {
  const titleId = useId();
  const box = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useBackCloses(true, onClose);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    heading.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab' || !box.current) return;
      const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === heading.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, []);

  // At the end of the page: inside a floating card it would lie under the top bar and the cards beside it, and move with it.
  return createPortal(
    <div className="dlg-scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} className={`dlg ${full ? 'is-full' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="dlg-head">
          <div className="stack gap-xs grow">
            <h2 id={titleId} ref={heading} tabIndex={-1}>
              {title}
            </h2>
            {intro && <p className="muted">{intro}</p>}
          </div>
          <button type="button" className="btn ghost icon" aria-label="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>
        <div className="dlg-body stack">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
