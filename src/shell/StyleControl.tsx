/**
 * "How you want to drive": the level name, a bar with one stop per level from least fuel to most fun, and what the level
 * is like, in words. No MPG or cost: those belong to a planned trip.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { EFFICIENCY_LEVELS, levelForExhilaration } from '../shared/style';
import { useAppStore } from '../state/store';
import './StyleControl.css';
import { FEEL_SENTENCE } from './StyleFeel';

const STYLE_COMMIT_DELAY_MS = 250;
const LAST = EFFICIENCY_LEVELS.length - 1;
const stopOf = (exhilaration: number) => EFFICIENCY_LEVELS.indexOf(levelForExhilaration(exhilaration));

export function StyleControl({ label }: { label?: string }) {
  const feelId = useId();
  const exhilaration = useAppStore((s) => s.style.exhilaration);
  const setExhilaration = useAppStore((s) => s.setExhilaration);
  // Moves locally at once. The store gets the value when the knob is let go, or shortly after the last key: every stop on
  // the way would re-plan the drive and swap the route on screen.
  /** The stop the knob is at: an index into EFFICIENCY_LEVELS. */
  const [draft, setDraft] = useState(() => stopOf(exhilaration));
  /** The value on its way to the store. A ref: a pointer or key event can arrive before the last move has re-rendered. */
  const pending = useRef<number | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const dragging = useRef(false);
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => setDraft(stopOf(exhilaration)), [exhilaration]);
  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const v = pending.current;
    pending.current = undefined;
    if (v !== undefined) setExhilaration(EFFICIENCY_LEVELS[v].exhilaration);
  }, [setExhilaration]);
  // Closing the panel right after a change keeps it.
  useEffect(() => flush, [flush]);

  const move = (stop: number) => {
    const v = Math.min(LAST, Math.max(0, Math.round(stop)));
    if (v === (pending.current ?? draft)) return;
    setDraft(v);
    pending.current = v;
    window.clearTimeout(timer.current);
    if (!dragging.current) timer.current = window.setTimeout(flush, STYLE_COMMIT_DELAY_MS);
  };
  const fromPointer = (clientX: number) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    move(((clientX - rect.left) / rect.width) * LAST);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    fromPointer(e.clientX);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragging.current) fromPointer(e.clientX);
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    flush();
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const at = pending.current ?? draft;
    let next: number | undefined;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = at + 1;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = at - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = LAST;
    if (next === undefined) return;
    e.preventDefault();
    move(next);
  };

  const level = EFFICIENCY_LEVELS[draft];

  return (
    <div className="style-control">
      <div className="style-control-head">
        {label && <span className="label">{label}</span>}
        <strong>{level.name}</strong>
      </div>
      <p className="style-control-feel" id={feelId}>
        <span key={level.id}>{FEEL_SENTENCE[level.id]}</span>
      </p>
      <div
        className="style-meter"
        ref={barRef}
        role="slider"
        tabIndex={0}
        aria-label="Driving style, least fuel to most fun"
        aria-valuemin={1}
        aria-valuemax={LAST + 1}
        aria-valuenow={draft + 1}
        aria-valuetext={level.name}
        aria-describedby={feelId}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onKeyDown}
      >
        {EFFICIENCY_LEVELS.map((l, i) => (
          <i key={l.id} style={{ left: `${(i / LAST) * 100}%` }} />
        ))}
        <span style={{ left: `${(draft / LAST) * 100}%` }} />
      </div>
      <div className="style-control-ends" aria-hidden>
        <span>Least fuel</span>
        <span>Most fun</span>
      </div>
    </div>
  );
}
