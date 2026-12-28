/**
 * US-only address typeahead (ARIA combobox) for one waypoint slot (WORKSTREAM B).
 * Debounced search via /api/geocode/search, with the places picked before shown at once (recentPlaces.ts); keyboard
 * navigation, loading, empty and error states.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { searchAddresses } from './geocodeApi';
import { clearRecentPlaces, matchingRecentPlaces, recentPlaces, rememberPlace, withRecentPlaces } from './recentPlaces';
import { NARROW_QUERY } from '../drives/useIsNarrow';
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
  const [recent, setRecent] = useState<GeocodeResult[]>([]);
  /** The last search's results; they stay while the next one runs. */
  const [found, setFound] = useState<GeocodeResult[]>([]);
  // Found places go below the recent ones already shown, so nothing moves under the finger.
  const results = useMemo(() => withRecentPlaces(recent, found), [recent, found]);
  const setResults = (next: GeocodeResult[]) => {
    setRecent([]);
    setFound(next);
  };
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
    // Places picked before are there at once. None is active yet: Enter must not take one the user hasn't looked at.
    const before = editing ? matchingRecentPlaces(q) : [];
    setRecent(before);
    setActive(-1);
    if (before.length) openIfFocused();
    if (!editing || q.length < 2) {
      setStatus('idle');
      setFound([]);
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
          setFound(r);
          setStatus('ready');
          setActive((i) => (i >= 0 && i < before.length ? i : before.length + r.length ? 0 : -1));
          openIfFocused();
        },
        () => {
          if (controller.signal.aborted) return;
          setFound([]);
          setStatus('error');
          openIfFocused();
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      controller.abort();
      window.clearTimeout(t);
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- near only biases ranking; waitForBorder already triggers when usBorder resolves for typed coordinates.
  }, [text, editing, waitForBorder]);

  useEffect(() => () => window.clearTimeout(blurTimer.current), []);

  const choose = (r: GeocodeResult) => {
    rememberPlace(r);
    onSelect(r);
    setText(r.label);
    setEditing(false);
    setOpen(false);
    setResults([]);
  };

  /** The list an empty field opens with: it ends with a row that clears it. */
  const clearable = results.length > 0 && !text.trim();
  const rows = results.length + (clearable ? 1 : 0);
  const forget = () => {
    clearRecentPlaces();
    setResults([]);
    setOpen(false);
  };

  // In a low window the start card's foot would cover it. (On a phone the sheet makes room for the keyboard itself.)
  useEffect(() => {
    if (open && rows && !window.matchMedia?.(NARROW_QUERY).matches) document.getElementById(listId)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, rows, listId]);

  // The arrow keys can reach rows below what the list shows.
  const arrowed = useRef(false);
  useEffect(() => {
    if (arrowed.current) document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
    arrowed.current = false;
  }, [active, open, listId]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    arrowed.current = e.key === 'ArrowDown' || e.key === 'ArrowUp';
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open && results.length) setOpen(true);
      setActive((i) => (rows ? (i + 1) % rows : -1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => (rows ? (i <= 0 ? rows : i) - 1 : -1));
    } else if (e.key === 'Enter') {
      if (open && active >= 0 && active === results.length && clearable) {
        e.preventDefault();
        forget();
      } else if (open && results[active]) {
        e.preventDefault();
        choose(results[active]);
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
              if (editing && results.length) return setOpen(true);
              if (text.trim()) return;
              const all = recentPlaces();
              setRecent(all);
              setActive(-1);
              setOpen(all.length > 0);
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
          {open && results.length === 0 && (status === 'error' || status === 'ready') && (
            <div className="ai-list ai-msg" role="status">
              {status === 'error'
                ? 'Address search is unavailable. Pick this point on the map.'
                : 'No US matches. Try a fuller address or pick the point on the map.'}
            </div>
          )}
          <ul id={listId} role="listbox" aria-label={`${label} suggestions`} className="ai-list" hidden={!open || results.length === 0}>
            {clearable && (
              <li role="presentation" className="ai-opt-kind ai-list-head">
                Recent
              </li>
            )}
            {results.map((r, i) => (
              <li
                key={r.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`ai-opt ${i === active ? 'is-active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => setActive(i)}
                onClick={() => choose(r)}
              >
                <span className="ai-opt-label">{r.label}</span>
                <span className="ai-opt-kind">{r.kind}</span>
              </li>
            ))}
            {clearable && (
              <li
                id={`${listId}-${results.length}`}
                role="option"
                aria-selected={active === results.length}
                className={`ai-opt ai-forget ${active === results.length ? 'is-active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => setActive(results.length)}
                onClick={forget}
              >
                Clear recent places
              </li>
            )}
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
