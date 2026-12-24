/** Two or three equal choices in a bar; the raised one slides to the pick. Styles: `.seg` in global.css. */
import type { CSSProperties } from 'react';

export function Seg<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChange: (v: T) => void;
}) {
  const at = options.findIndex(([v]) => v === value);
  return (
    <div className="seg" role="group" aria-label={label} style={{ '--seg-n': options.length, '--seg-at': Math.max(0, at) } as CSSProperties}>
      {at >= 0 && <span className="seg-thumb" aria-hidden />}
      {options.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}
