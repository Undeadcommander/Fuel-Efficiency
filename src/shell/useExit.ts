/** Keeps a popover's last content on screen for `ms` after it closes, so it can animate out. */
import { useEffect, useState } from 'react';

export function useExit<T>(value: T | undefined, ms: number): { shown: T | undefined; leaving: boolean } {
  const [last, setLast] = useState(value);
  useEffect(() => {
    if (value !== undefined) {
      setLast(value);
      return;
    }
    const t = window.setTimeout(() => setLast(undefined), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return value !== undefined ? { shown: value, leaving: false } : { shown: last, leaving: last !== undefined };
}
