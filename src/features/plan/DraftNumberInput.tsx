/**
 * WORKSTREAM C: a number input that keeps what the user is typing and commits sparingly.
 *
 * Each commit re-plans the route (100-800 ms), so typing "100" must not commit "1", "10" and
 * "100". The field commits on Enter, on blur, on unmount with an unsaved edit, and (only when
 * `debounceMs` is set) after a pause in typing. Once the user types, the store value no longer
 * overwrites the text until they leave the field or press Enter, so "4." or "4.5" survive a
 * commit mid-typing.
 */
import { useEffect, useRef, useState, type InputHTMLAttributes, type Ref } from 'react';

export interface DraftNumberInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue' | 'onChange' | 'type' | 'min' | 'max' | 'onBlur' | 'onFocus'> {
  /** The committed value (from the store). */
  value: number;
  min: number;
  max: number;
  /** Called with a clamped, rounded value when the user commits an edit. */
  onCommit: (n: number) => void;
  /** Live, uncommitted value while typing (e.g. to move a paired slider). Also called with the committed value when an edit is abandoned. */
  onDraft?: (n: number) => void;
  /**
   * The value to fall back to when an edit is abandoned (Escape, or leaving the field empty/invalid). Defaults to
   * `value`; pass it when `value` is a live draft rather than the committed value.
   */
  revertValue?: number;
  /** Also commit after this long without typing. Omit to commit only on Enter/blur. */
  debounceMs?: number;
  inputRef?: Ref<HTMLInputElement>;
}

export function DraftNumberInput({ value, revertValue, min, max, onCommit, onDraft, debounceMs, inputRef, onKeyDown, className, ...rest }: DraftNumberInputProps) {
  const [text, setText] = useState(String(value));
  const textRef = useRef(text);
  /** The user has typed since focusing the field: their text wins over store updates. */
  const typing = useRef(false);
  const dirty = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const valueRef = useRef(revertValue ?? value);
  valueRef.current = revertValue ?? value;
  const draftRef = useRef(onDraft);
  draftRef.current = onDraft;

  const show = (t: string) => {
    textRef.current = t;
    setText(t);
  };

  const parse = (raw: string): number | undefined => {
    if (raw.trim() === '') return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) return undefined;
    return Math.round(Math.min(max, Math.max(min, n)));
  };

  /** Commits the current text when it was edited; returns the committed (or current) value. */
  const commit = (): number => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    const n = parse(textRef.current);
    if (n === undefined) {
      // Empty or invalid text is abandoned (the caller shows the value again), not saved later.
      dirty.current = false;
      draftRef.current?.(valueRef.current);
      return valueRef.current;
    }
    if (!dirty.current) return n;
    dirty.current = false;
    commitRef.current(n);
    return n;
  };
  const commitLatest = useRef(commit);
  commitLatest.current = commit;

  // Follow the store, but never while the user is typing in the field.
  useEffect(() => {
    if (!typing.current) show(String(value));
  }, [value]);

  // Leaving with an unsaved edit (e.g. "Done" closes the editor) still saves it.
  useEffect(
    () => () => {
      if (dirty.current) commitLatest.current();
      window.clearTimeout(timer.current);
    },
    [],
  );

  return (
    <input
      {...rest}
      ref={inputRef}
      type="number"
      inputMode="decimal"
      className={className}
      min={min}
      max={max}
      value={text}
      onFocus={() => {
        typing.current = false;
      }}
      onChange={(e) => {
        const raw = e.target.value;
        show(raw);
        typing.current = true;
        dirty.current = true;
        const n = parse(raw);
        if (n !== undefined) onDraft?.(n);
        if (debounceMs !== undefined) {
          window.clearTimeout(timer.current);
          timer.current = n === undefined ? undefined : window.setTimeout(() => commitLatest.current(), debounceMs);
        }
      }}
      onBlur={() => {
        typing.current = false;
        show(String(commit()));
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          typing.current = false;
          show(String(commit()));
        } else if (e.key === 'Escape' && typing.current) {
          // Cancel the edit; the event still bubbles so an editor can close.
          window.clearTimeout(timer.current);
          typing.current = false;
          dirty.current = false;
          draftRef.current?.(valueRef.current);
          show(String(valueRef.current));
        }
        onKeyDown?.(e);
      }}
    />
  );
}
