import type { CSSProperties } from 'react';

/**
 * Inline style for a `.range` slider (src/styles/global.css): how far along the track the value sits, 0 to 1, so the
 * track fills with the brand color up to the thumb. Firefox fills it natively; Chromium and Safari need this.
 */
export function rangeFill(value: number, min: number, max: number): CSSProperties {
  const p = max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0;
  return { '--range-p': p } as CSSProperties;
}
