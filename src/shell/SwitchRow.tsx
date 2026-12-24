/** A setting that is on or off: its name and a short explanation on the left, the switch on the right. */
import { useId } from 'react';
import './SwitchRow.css';

export interface SwitchRowProps {
  title: string;
  detail?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}

export function SwitchRow({ title, detail, checked, disabled, onChange }: SwitchRowProps) {
  const id = useId();
  return (
    <label className="switch-row">
      <span className="switch-text">
        <span className="switch-title" id={`${id}-t`}>
          {title}
        </span>
        {detail && (
          <span className="muted" id={`${id}-d`}>
            {detail}
          </span>
        )}
      </span>
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={checked}
        disabled={disabled}
        aria-labelledby={`${id}-t`}
        aria-describedby={detail ? `${id}-d` : undefined}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}
