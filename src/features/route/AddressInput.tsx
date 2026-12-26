/**
 * US-only address typeahead (ARIA combobox) for one waypoint slot (WORKSTREAM B).
 * Debounced search via /api/geocode/search, keyboard navigation, loading,
 * empty and error states.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { searchAddresses } from './geocodeApi';
import type { GeocodeResult } from '../../shared/api';
import type { LatLng, Waypoint } from '../../shared/types';
import { knownOutsideUs, useUsBoundary } from '../../shared/usBoundaryLazy';
import { isFilled } from './waypoints';

export interface AddressInputProps {
  label: string;
  value: Waypoint;
  near?: LatLng;
  disabled?: boolean;
  /** Inline validation error for this point (e.g. outside the US). */
  error?: string;
  placeholder?: string;
  onSelect: (result: GeocodeResult) => void;
  onClear: () => void;
  /** Extra buttons shown beside the input (locate, reorder, remove). */
  actions?: ReactNode;
  /** Marker badge shown before the label ("▶", "1", "⚑"). */
  badge?: ReactNode;
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

export const SEARCH_DEBOUNCE_MS = 250;
const COORDS_RE = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

export function AddressInput({ label, value, near, disabled, error, placeholder, onSelect, onClear, actions, badge }: AddressInputProps) {
  const uid = useId();
  const inputId = `${uid}-input`;
  const listId = `${uid}-list`;
  const errorId = `${uid}-error`;
  const hintId = `${uid}-hint`;
  const [text, setText] = useState(value.label);
  const [editing, setEditing] = useState(false);
  const [results, setResults] = useState<GeocodeResult[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const blurTimer = useRef<number | undefined>(undefined);
  // Late (debounced / in-flight) results may only open the list while this field has focus and was not dismissed;
  // otherwise Start's suggestions pop open over Destination while the user is typing there.
  const focusedRef = useRef(false);
  const openIfFocused = () => {
    if (focusedRef.current) setOpen(true);
  };

  // Mirror external changes (map click, drag, GPX). A new point from outside wins over half-typed text.
  const lastPoint = useRef(`${value.lat},${value.lng}`);
  useEffect(() => {
    const point = `${value.lat},${value.lng}`;
    const movedElsewhere = point !== lastPoint.current;
    lastPoint.current = point;
    if (movedElsewhere && editing) {
      setEditing(false);
      setOpen(false);
      setResults([]);
    }
    if (!editing || movedElsewhere) setText(value.label);
  }, [value.label, value.lat, value.lng, editing]);

  const typedCoords = editing && COORDS_RE.test(text.trim());
  const usBorder = useUsBoundary(typedCoords);
  const waitForBorder = typedCoords && usBorder === 'loading';
  useEffect(() => {
    const q = text.trim();
    if (!editing || q.length < 2) {
      setStatus('idle');
      setResults([]);
      return;
    }
    const coordMatch = q.match(COORDS_RE);
    if (waitForBorder) {
      setStatus('loading');
      return;
    }
    if (coordMatch && usBorder === 'ready') {
      const lat = Number(coordMatch[1]);
      const lng = Number(coordMatch[2]);
      if (!knownOutsideUs({ lat, lng })) {
        const label = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
        setResults([{ id: `coords-${label}`, label, kind: 'Coordinates', lat, lng }]);
        setStatus('ready');
        setActive(0);
        openIfFocused();
        return;
      }
    }
    const controller = new AbortController();
    const t = window.setTimeout(() => {
      setStatus('loading');
      searchAddresses(q, near, controller.signal).then(
        (r) => {
          if (controller.signal.aborted) return;
          setResults(r);
          setStatus('ready');
          setActive(r.length ? 0 : -1);
          openIfFocused();
        },
        () => {
          if (controller.signal.aborted) return;
          setResults([]);
          setStatus('error');
          openIfFocused();
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      controller.abort();
      window.clearTimeout(t);
    };
    // `near` only biases ranking; don't re-search when it moves.
  }, [text, editing, waitForBorder]);

  useEffect(() => () => window.clearTimeout(blurTimer.current), []);

  const choose = (r: GeocodeResult) => {
    onSelect(r);
    setText(r.label);
    setEditing(false);
    setOpen(false);
    setResults([]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open && results.length) setOpen(true);
      setActive((i) => (results.length ? (i + 1) % results.length : -1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => (results.length ? (i - 1 + results.length) % results.length : -1));
    } else if (e.key === 'Enter') {
      if (open && results.length) {
        e.preventDefault();
        choose(results[Math.max(0, active)]);
      } else if (editing && text.trim() !== value.label.trim()) {
        // Don't submit the planner with a half-typed address.
        e.preventDefault();
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        setOpen(false);
      } else if (editing) {
        setEditing(false);
        setText(value.label);
      }
    }
  };

  const filled = isFilled(value);
  const pending = editing && text.trim() !== value.label.trim() && text.trim().length > 0 && !open;
  const describedBy = [error ? errorId : '', pending ? hintId : ''].filter(Boolean).join(' ') || undefined;

  return (
    <div className="ai field">
      <label htmlFor={inputId} className="label ai-label">
        {badge}
        {label}
      </label>
      <div className="ai-row">
        <div className="ai-box">
          <input
            id={inputId}
            className="input"
            type="text"
            role="combobox"
            autoComplete="off"
            autoCorrect="off"
            enterKeyHint="search"
            spellCheck={false}
            aria-autocomplete="list"
            aria-expanded={open && results.length > 0}
            aria-controls={listId}
            aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={describedBy}
            placeholder={placeholder ?? 'Search a US address or place'}
            value={text}
            disabled={disabled}
            onChange={(e) => {
              focusedRef.current = true; // typing implies focus
              setText(e.target.value);
              setEditing(true);
              if (!e.target.value.trim() && filled) onClear();
            }}
            onFocus={() => {
              focusedRef.current = true;
              window.clearTimeout(blurTimer.current);
              if (editing && results.length) setOpen(true);
            }}
            onBlur={() => {
              focusedRef.current = false;
              blurTimer.current = window.setTimeout(() => setOpen(false), 120);
            }}
            onKeyDown={onKeyDown}
          />
          {status === 'loading' && <span className="spinner ai-spin" aria-hidden />}
          {filled && !editing && !disabled && (
            <button
              type="button"
              className="ai-clear"
              aria-label={`Clear ${label.toLowerCase()}`}
              onClick={() => {
                onClear();
                setText('');
              }}
            >
              ×
            </button>
          )}
          {open && (status === 'error' || (status === 'ready' && results.length === 0)) && (
            <div className="ai-list ai-msg" role="status">
              {status === 'error'
                ? 'Address search is unavailable. Pick this point on the map.'
                : 'No US matches. Try a fuller address or pick the point on the map.'}
            </div>
          )}
          <ul id={listId} role="listbox" aria-label={`${label} suggestions`} className="ai-list" hidden={!open || results.length === 0}>
            {results.map((r, i) => (
              <li
                key={r.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`ai-opt ${i === active ? 'is-active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(r)}
              >
                <span className="ai-opt-label">{r.label}</span>
                <span className="ai-opt-kind">{r.kind}</span>
              </li>
            ))}
          </ul>
        </div>
        {actions}
      </div>
      {error && (
        <span id={errorId} className="ai-error" role="alert">
          {error}
        </span>
      )}
      {pending && !error && (
        <span id={hintId} className="subtle">
          Pick a suggestion to set this point.
        </span>
      )}
    </div>
  );
}
