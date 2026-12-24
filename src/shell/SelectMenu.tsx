/**
 * A select with our own animated list, where options can carry a line of explanation. Select-only combobox pattern:
 * focus stays on the button; arrows, Home/End, typing, Enter/Space, Escape and Tab work as in a native select.
 */
import { useId, useRef, useState } from 'react';
import { CheckIcon, ChevronDown } from './icons';
import './SelectMenu.css';
import { useDismiss } from './useDismiss';

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  note?: string;
}

const TYPE_RESET_MS = 600;

export function SelectMenu<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<SelectOption<T>>;
  value: T;
  onChange: (v: T) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const selected = Math.max(0, options.findIndex((o) => o.value === value));
  const [active, setActive] = useState(selected);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const typed = useRef({ text: '', at: 0 });
  useDismiss(open, () => setOpen(false), root, button);

  const show = (index = selected) => {
    setActive(index);
    setOpen(true);
    // In a scrolling panel the list may start below the fold.
    requestAnimationFrame(() => list.current?.scrollIntoView?.({ block: 'nearest' }));
  };
  const pick = (index: number) => {
    setOpen(false);
    const o = options[index];
    if (o && o.value !== value) onChange(o.value);
  };
  const typeTo = (char: string) => {
    const now = Date.now();
    const text = (now - typed.current.at < TYPE_RESET_MS ? typed.current.text : '') + char.toLowerCase();
    typed.current = { text, at: now };
    const from = open ? active : selected;
    // One letter steps through its matches; more letters narrow down from where we are.
    const start = text.length > 1 ? from : from + 1;
    for (let i = 0; i < options.length; i++) {
      const at = (start + i) % options.length;
      if (options[at]!.label.toLowerCase().startsWith(text)) return show(at);
    }
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey) return;
    const last = options.length - 1;
    const typing = e.key.length === 1 && (e.key !== ' ' || Date.now() - typed.current.at < TYPE_RESET_MS);
    if (typing) typeTo(e.key);
    else if (e.key === 'Tab') {
      if (open) pick(active);
      return;
    } else if (!open) {
      if (!['ArrowDown', 'ArrowUp', 'Enter', ' ', 'Home', 'End'].includes(e.key)) return;
      show(e.key === 'Home' ? 0 : e.key === 'End' ? last : selected);
    } else if (e.key === 'Enter' || e.key === ' ' || (e.key === 'ArrowUp' && e.altKey)) pick(active);
    else if (e.key === 'ArrowDown') setActive(Math.min(last, active + 1));
    else if (e.key === 'ArrowUp') setActive(Math.max(0, active - 1));
    else if (e.key === 'Home') setActive(0);
    else if (e.key === 'End') setActive(last);
    else return;
    e.preventDefault();
  };

  return (
    <div className="select-menu" ref={root}>
      <button
        ref={button}
        type="button"
        role="combobox"
        className="select select-menu-button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        value={value}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
      >
        <span>{options[selected]?.label}</span>
        <ChevronDown size={18} />
      </button>
      {/* Always in the page so closing animates too; hidden from everyone while closed. */}
      <ul ref={list} id={`${id}-list`} role="listbox" aria-label={label} aria-hidden={!open} className={`select-menu-list ${open ? 'is-open' : ''}`}>
        {options.map((o, i) => (
          <li
            key={o.value}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === selected}
            className={i === active ? 'is-active' : undefined}
            onPointerMove={() => i !== active && setActive(i)}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => pick(i)}
          >
            <span className="select-menu-text">
              <strong>{o.label}</strong>
              {o.note && <span>{o.note}</span>}
            </span>
            {i === selected && <CheckIcon size={18} />}
          </li>
        ))}
      </ul>
    </div>
  );
}
