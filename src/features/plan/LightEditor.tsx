/**
 * WORKSTREAM C: per-light editor (red chance + wait at a red), shared by the cue-list chip
 * and the map's control popup. Fields commit on Enter / blur only (each commit re-plans).
 */
import { useId, useRef, type Ref } from 'react';
import { RED_WAIT_RANGE_S } from '../../shared/signals';
import type { SignalSettings, TrafficControlKind } from '../../shared/types';
import { DraftNumberInput } from './DraftNumberInput';
import './LightEditor.css';

/** What one light currently uses, and whether each value is the user's own. */
export interface LightValues {
  chancePct: number;
  chanceCustom: boolean;
  /** Only traffic lights at intersections have a user wait; crosswalk lights use a fixed dwell. */
  waitS?: number;
  waitCustom: boolean;
}

export function lightValues(key: string, kind: TrafficControlKind | undefined, s: SignalSettings): LightValues {
  const o = s.overrides[key];
  const chance = o ?? (kind === 'pedestrian-signal' ? s.pedestrianRedChance : s.redChance);
  const w = kind === 'pedestrian-signal' ? undefined : s.waitOverrides?.[key];
  return {
    chancePct: Math.round(chance * 100),
    chanceCustom: o !== undefined,
    waitS: kind === 'pedestrian-signal' ? undefined : Math.round(w ?? s.redWaitS),
    waitCustom: w !== undefined,
  };
}

/** "Red ~40% · 30 s" (defaults) / "Red 80% · 45 s" (custom values drop the "~"). */
export function lightSummary(v: LightValues): string {
  const chance = `Red ${v.chanceCustom ? '' : '~'}${v.chancePct}%`;
  return v.waitS === undefined ? chance : `${chance} · ${v.waitS} s`;
}

/** Number of distinct per-light settings (a light with both a chance and a wait counts once). */
export function overrideCount(s: SignalSettings): number {
  return new Set([...Object.keys(s.overrides), ...Object.keys(s.waitOverrides ?? {})]).size;
}

export interface LightEditorProps {
  controlKey: string;
  values: LightValues;
  /** Used in field names, e.g. the cue title or "Traffic light at Alma St". */
  name: string;
  onChance: (key: string, chance: number | undefined) => void;
  onWait?: (key: string, waitS: number | undefined) => void;
  /** Other lights covered by the same setting (they sit within ~11 m of each other). */
  sharedWith?: number;
  firstInputRef?: Ref<HTMLInputElement>;
  /** "Red chance (%)" in the cue list; shorter labels fit the map popup. */
  compact?: boolean;
}

export function LightEditor({ controlKey, values, name, onChance, onWait, sharedWith = 0, firstInputRef, compact = false }: LightEditorProps) {
  const chanceId = useId();
  const waitId = useId();
  const chanceRef = useRef<HTMLInputElement | null>(null);
  const waitRef = useRef<HTMLInputElement | null>(null);
  const showWait = values.waitS !== undefined && Boolean(onWait);

  const setChanceRef = (el: HTMLInputElement | null) => {
    chanceRef.current = el;
    if (typeof firstInputRef === 'function') firstInputRef(el);
    else if (firstInputRef) firstInputRef.current = el;
  };

  return (
    <div className="light-editor">
      <div className="light-editor-row">
        <label htmlFor={chanceId} className="subtle light-editor-label">
          {compact ? 'Red chance %' : 'Red chance (%)'}
        </label>
        <DraftNumberInput
          id={chanceId}
          inputRef={setChanceRef}
          className="input light-editor-input"
          value={values.chancePct}
          min={0}
          max={100}
          step={5}
          onCommit={(pct) => onChance(controlKey, pct / 100)}
        />
        <button
          type="button"
          className="btn sm ghost"
          disabled={!values.chanceCustom}
          aria-label={`Use default red chance for ${name}`}
          onClick={() => {
            onChance(controlKey, undefined);
            // The button disables itself; keep focus in the editor instead of dropping it to <body>.
            chanceRef.current?.focus();
          }}
        >
          Use default
        </button>
      </div>
      {showWait && (
        <div className="light-editor-row">
          <label htmlFor={waitId} className="subtle light-editor-label">
            {compact ? 'Wait (s)' : 'Wait at this light (s)'}
          </label>
          <DraftNumberInput
            id={waitId}
            inputRef={waitRef}
            className="input light-editor-input"
            value={values.waitS!}
            min={RED_WAIT_RANGE_S.min}
            max={RED_WAIT_RANGE_S.max}
            step={5}
            onCommit={(s) => onWait!(controlKey, s)}
          />
          <button
            type="button"
            className="btn sm ghost"
            disabled={!values.waitCustom}
            aria-label={`Use default wait for ${name}`}
            onClick={() => {
              onWait!(controlKey, undefined);
              waitRef.current?.focus();
            }}
          >
            Use default
          </button>
        </div>
      )}
      {sharedWith > 0 && (
        <p className="subtle light-editor-shared">
          Shared with {sharedWith} nearby {sharedWith === 1 ? 'light' : 'lights'}: they are too close together to set apart.
        </p>
      )}
    </div>
  );
}
