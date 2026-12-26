/**
 * A select with our own animated list, where options can carry a line of explanation. Select-only combobox pattern:
 * focus stays on the button; arrows, Home/End, typing, Enter/Space, Escape and Tab work as in a native select.
 * As there, the list floats over everything (a popover): the card its button is in neither cuts it off nor scrolls for it.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { CheckIcon, ChevronDown } from './icons';
import './SelectMenu.css';
import { unroll } from './unroll';
import { useDismiss } from './useDismiss';

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  note?: string;
}

const TYPE_RESET_MS = 600;
const FLOATS = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;
const MAX_HEIGHT = 320;
/** From the window's edges. */
const EDGE = 12;

export function SelectMenu<T extends string>({
  id: buttonId,
  label,
  options,
  value,
  onChange,
}: {
  /** Of the button, for a visible `<label htmlFor>`; otherwise `label` names it. */
  id?: string;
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
  };

  /** Whether the list is on screen: also while it folds away. */
  const there = useRef(false);
  useLayoutEffect(() => {
    const el = list.current;
    const b = button.current;
    if (!el || !b || there.current === open || !FLOATS) return;
    there.current = open;
    if (open) root.current!.classList.add('is-there');
    const at = b.getBoundingClientRect();
    if (open) {
      if (!el.matches(':popover-open')) el.showPopover();
      const below = window.innerHeight - at.bottom - EDGE;
      const above = at.top - EDGE;
      const up = Math.min(el.scrollHeight + 2, MAX_HEIGHT) > below && above > below;
      root.current!.classList.toggle('is-up', up);
      el.style.setProperty('--button-w', `${at.width}px`);
      el.style.maxHeight = `${Math.min(MAX_HEIGHT, up ? above : below)}px`;
      // One shape with its button: their borders share a line.
      el.style.top = up ? 'auto' : `${at.bottom - 1}px`;
      el.style.bottom = up ? `${window.innerHeight - at.top - 1}px` : 'auto';
      el.style.left = `${Math.max(EDGE, Math.min(at.left, document.documentElement.clientWidth - EDGE - el.offsetWidth))}px`;
    }
    unroll(el, open, at.width, root.current!.classList.contains('is-up'), () => {
      if (open) return;
      el.hidePopover();
      root.current?.classList.remove('is-there');
    });
  }, [open]);
  // It doesn't follow its button: when that moves, it closes, as a native one does.
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => e.target !== list.current && setOpen(false);
    window.addEventListener('scroll', away, { capture: true, passive: true });
    window.addEventListener('resize', away);
    window.addEventListener('sheetmove', away); // a phone's card (Sheet.tsx)
    return () => {
      window.removeEventListener('scroll', away, { capture: true });
      window.removeEventListener('resize', away);
      window.removeEventListener('sheetmove', away);
    };
  }, [open]);
  // A long list scrolls: the active option stays in it.
  useEffect(() => {
    const el = list.current;
    const on = open ? (el?.children[active] as HTMLElement | undefined) : undefined;
    if (!el || !on) return;
    if (on.offsetTop < el.scrollTop) el.scrollTop = on.offsetTop - 6;
    else {
      // Its full height: it may still be opening.
      const view = Math.min(el.scrollHeight, parseFloat(el.style.maxHeight) || el.clientHeight);
      if (on.offsetTop + on.offsetHeight > el.scrollTop + view) el.scrollTop = on.offsetTop + on.offsetHeight - view + 6;
    }
  }, [open, active]);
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
    } else if (e.key === 'Escape') setOpen(false); // only the list: what it is in sees that the key was used
    else if (e.key === 'Enter' || e.key === ' ' || (e.key === 'ArrowUp' && e.altKey)) pick(active);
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
        id={buttonId}
        type="button"
        role="combobox"
        className="select select-menu-button"
        aria-label={buttonId ? undefined : label}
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
      {/* Always in the page; hidden from everyone while closed. */}
      <ul ref={list} popover={FLOATS ? 'manual' : undefined} id={`${id}-list`} role="listbox" aria-label={label} aria-hidden={!open} className={`select-menu-list ${open ? 'is-open' : ''}`}>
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
