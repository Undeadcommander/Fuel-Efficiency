/** A labeled SelectMenu, for forms. */
import { useId } from 'react';
import { SelectMenu } from './SelectMenu';

export interface SelectFieldProps {
  label: string;
  value: string;
  options: ReadonlyArray<readonly [value: string, label: string]>;
  onChange: (v: string) => void;
}

export function SelectField({ label, value, options, onChange }: SelectFieldProps) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <SelectMenu id={id} label={label} value={value} options={options.map(([v, l]) => ({ value: v, label: l }))} onChange={onChange} />
    </div>
  );
}
