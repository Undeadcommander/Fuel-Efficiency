/**
 * WORKSTREAM C: mounts its children only while the page is printing. The cue sheet is hidden
 * on screen, yet on a long route it is 1,000+ table rows that every re-plan would re-render.
 * `beforeprint` fires before the print layout is made, and flushSync renders in time for it.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

export function PrintOnly({ children }: { children: ReactNode }) {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const start = () => flushSync(() => setPrinting(true));
    const stop = () => setPrinting(false);
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('print') : undefined;
    const onMedia = (e: MediaQueryListEvent) => (e.matches ? start() : stop());
    window.addEventListener('beforeprint', start);
    window.addEventListener('afterprint', stop);
    mq?.addEventListener?.('change', onMedia);
    return () => {
      window.removeEventListener('beforeprint', start);
      window.removeEventListener('afterprint', stop);
      mq?.removeEventListener?.('change', onMedia);
    };
  }, []);
  return printing ? <>{children}</> : null;
}
