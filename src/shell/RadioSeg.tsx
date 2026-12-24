/** A short single choice as joined segments. Native radios, so arrow keys and form semantics come for free. */
import { useId, type CSSProperties } from 'react';
import './RadioSeg.css';

export function RadioSeg<T extends string>({
  labelledBy,
  describedBy,
  options,
  value,
  onChange,
  equal = false,
}: {
  labelledBy: string;
  describedBy?: string;
  options: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChange: (v: T) => void;
  /** Same width for every choice, filling the row; the raised one then slides to the pick. For four or more. */
  equal?: boolean;
}) {
  const name = useId();
  return (
    <div
      className={`radio-seg ${equal ? 'is-equal' : ''}`}
      role="radiogroup"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      style={equal ? ({ '--seg-n': options.length, '--seg-at': options.findIndex(([v]) => v === value) } as CSSProperties) : undefined}
    >
      {equal && <span className="seg-thumb" aria-hidden />}
      {options.map(([v, label]) => (
        <label key={v} className={v === value ? 'is-on' : undefined}>
          <input type="radio" name={name} value={v} checked={v === value} onChange={() => onChange(v)} />
          {label}
        </label>
      ))}
    </div>
  );
}
