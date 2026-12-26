/**
 * One question of the car picker (year, make, model, version): a row that says what was picked and unfolds its list in
 * place. The rows share one box, and only one is open at a time. The list is one Tab stop; arrows move inside it.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { CheckIcon, ChevronDown } from '../../shell/icons';
import { SearchIcon } from '../../shell/menuIcons';
import { Unfold } from '../../shell/Unfold';
import '../../shell/rise.css';
import './PickRow.css';
import type { RequestState } from './useRequest';

export interface PickItem {
  value: string;
  label: string;
  note?: string;
}

export interface PickRowProps {
  label: string;
  value: string;
  /** What to show for `value` while its list has not loaded. */
  valueLabel?: string;
  placeholder: string;
  state: RequestState<unknown> & { retry: () => void };
  items: readonly PickItem[];
  open: boolean;
  onToggle: () => void;
  /** Put the keyboard in the list as soon as it is there: the row was opened by the pick before it. */
  takeFocus?: boolean;
  onFocused?: () => void;
  disabled?: boolean;
  emptyText?: string;
  /** Short values in columns (years). */
  grid?: boolean;
  /** Offered beside Retry when the list fails to load. */
  onManual?: () => void;
  onPick: (value: string) => void;
}

/** As many columns as PickRow.css draws. */
const COLUMNS = 4;
/** Longer lists get a search box. */
const SEARCH_FROM = 12;

export function PickRow({ label, value, valueLabel, placeholder, state, items, open, onToggle, takeFocus, onFocused, disabled, emptyText, grid, onManual, onPick }: PickRowProps) {
  const id = useId();
  const row = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const loading = state.status === 'loading';
  const failed = state.status === 'error';
  const empty = state.status === 'ready' && items.length === 0;
  const picked = items.find((i) => i.value === value);
  const text = value ? (picked?.label ?? valueLabel ?? value) : loading ? 'Loading…' : empty ? 'None listed' : placeholder;
  const ready = items.length > 0;
  const shown = open && ready && !failed;

  useEffect(() => {
    if (!shown || !takeFocus) return;
    // On a touch screen the search box would bring up the keyboard over the list.
    const typing = window.matchMedia?.('(pointer: fine)').matches ? row.current?.querySelector('input') : undefined;
    (typing ?? row.current?.querySelector<HTMLElement>('[data-pick][tabindex="0"]'))?.focus({ preventScroll: true });
    onFocused?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, takeFocus]);

  return (
    <div
      ref={row}
      className={`pick-row ${shown ? 'is-open' : ''}`}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !shown) return;
        e.preventDefault(); // only the list closes, not the card it is in
        onToggle();
        trigger.current?.focus();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="pick-row-button"
        aria-expanded={shown}
        aria-controls={`${id}-list`}
        aria-busy={loading || undefined}
        disabled={disabled || loading || empty || failed}
        onClick={onToggle}
      >
        <span className="pick-row-label">{label}</span>
        <span className={value ? 'pick-row-value' : 'pick-row-hint'}>{text}</span>
        {loading ? <span className="spinner" aria-hidden /> : <ChevronDown size={18} />}
      </button>
      <Unfold open={shown}>
        <div id={`${id}-list`}>
          <PickList label={label} items={items} value={value} grid={grid} onPick={onPick} />
        </div>
      </Unfold>
      {failed && (
        <span className="vp-field-error pick-row-message" role="alert">
          {state.error}{' '}
          <button type="button" className="btn ghost sm" onClick={state.retry}>
            Retry
          </button>
          {onManual && (
            <button type="button" className="btn ghost sm" onClick={onManual}>
              Enter manually
            </button>
          )}
        </span>
      )}
      {empty && emptyText && <span className="subtle pick-row-message">{emptyText}</span>}
    </div>
  );
}

function PickList({ label, items, value, grid, onPick }: Pick<PickRowProps, 'label' | 'items' | 'value' | 'grid' | 'onPick'>) {
  const [query, setQuery] = useState('');
  /** The options come up as the list opens, not again with every letter typed. */
  const [typed, setTyped] = useState(false);
  /** The option Tab lands on: the last one focused, else the picked one, else the first. */
  const [active, setActive] = useState(value);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  const found = q ? items.filter((i) => i.label.toLowerCase().includes(q)) : items;
  const at = Math.max(0, found.findIndex((i) => i.value === active));
  const search = !grid && items.length > SEARCH_FROM;

  // The picked one is in view, without scrolling the card around the list.
  useEffect(() => {
    const el = list.current;
    const on = el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (el && on) el.scrollTop = on.offsetTop - el.offsetTop - el.clientHeight / 2 + on.offsetHeight / 2;
  }, []);

  const focusAt = (i: number) => {
    const next = Math.min(found.length - 1, Math.max(0, i));
    list.current?.querySelectorAll<HTMLElement>('[data-pick]')[next]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const line = grid ? COLUMNS : 1;
    const next = { ArrowDown: at + line, ArrowUp: at - line, ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: found.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    focusAt(next);
  };

  return (
    <>
      {search && (
        <label className="pick-search">
          <SearchIcon />
          <input
            type="text"
            placeholder={`Find a ${label.toLowerCase()}`}
            aria-label={`Find a ${label.toLowerCase()}`}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setTyped(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (q && found[0]) onPick(found[0].value);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                focusAt(at);
              }
            }}
          />
        </label>
      )}
      <div ref={list} role="group" aria-label={label} className={`pick-list ${grid ? 'is-grid' : ''} ${typed ? '' : 'rise'}`} onKeyDown={onKeyDown}>
        {found.map((o, i) => (
          <button
            key={o.value}
            type="button"
            data-pick
            tabIndex={i === at ? 0 : -1}
            aria-pressed={o.value === value}
            onFocus={() => setActive(o.value)}
            onClick={() => onPick(o.value)}
          >
            <span>
              {o.label}
              {o.note && <span className="pick-note">{o.note}</span>}
            </span>
            {!grid && <CheckIcon size={18} />}
          </button>
        ))}
        {found.length === 0 && (
          <p className="subtle pick-none" role="status">
            No {label.toLowerCase()} by that name.
          </p>
        )}
      </div>
    </>
  );
}
