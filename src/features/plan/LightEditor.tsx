/**
 * WORKSTREAM C: per-light editor (red chance + wait at a red), shared by the cue-list chip
 * and the map's control popup. Fields commit on Enter / blur only (each commit re-plans).
 */
import { useId, useRef, type Ref } from 'react';
import { isLight, RED_WAIT_RANGE_S } from '../../shared/signals';
import type { DrivingCue, Maneuver, SignalEstimate, SignalSettings, TrafficControl, TrafficControlKind } from '../../shared/types';
import { DraftNumberInput } from './DraftNumberInput';
import './LightEditor.css';

/** Distance (m) within which a maneuver and a traffic control share an intersection (mirrors engine CONTROL_MERGE_RADIUS_M). */
const CONTROL_MANEUVER_RADIUS_M = 90;

/** What one light currently uses, and whether each value is the user's own or estimated. */
export interface LightValues {
  chancePct: number;
  chanceCustom: boolean;
  /** Only traffic lights at intersections have a user wait; crosswalk lights use a fixed dwell. */
  waitS?: number;
  waitCustom: boolean;
  chanceEstimated?: boolean;
  waitEstimated?: boolean;
}

export function isUsableEstimate(kind: TrafficControlKind | undefined, s: SignalSettings, estimate?: SignalEstimate): estimate is SignalEstimate {
  if (s.smartDefaults === false || !estimate) return false;
  if (kind !== undefined && !isLight(kind)) return false;
  return Number.isFinite(estimate.redChance) && Number.isFinite(estimate.waitS);
}

export function lightValues(key: string, kind: TrafficControlKind | undefined, s: SignalSettings, estimate?: SignalEstimate): LightValues {
  const o = s.overrides[key];
  const est = isUsableEstimate(kind, s, estimate) ? estimate : undefined;
  const estChance = est ? Math.min(1, Math.max(0, est.redChance)) : undefined;
  const chance = o ?? estChance ?? (kind === 'pedestrian-signal' ? s.pedestrianRedChance : s.redChance);
  const w = kind === 'pedestrian-signal' ? undefined : s.waitOverrides?.[key];
  const estWait =
    kind !== 'pedestrian-signal' && est ? Math.min(RED_WAIT_RANGE_S.max, Math.max(RED_WAIT_RANGE_S.min, est.waitS)) : undefined;
  const chanceCustom = o !== undefined;
  const waitCustom = w !== undefined;
  return {
    chancePct: Math.round(chance * 100),
    chanceCustom,
    waitS: kind === 'pedestrian-signal' ? undefined : Math.round(w ?? estWait ?? s.redWaitS),
    waitCustom,
    chanceEstimated: !chanceCustom && estChance !== undefined,
    waitEstimated: !waitCustom && estWait !== undefined,
  };
}

/** Every shown value comes from the light's estimate (nothing overridden). */
export function isEstimatedValues(v: LightValues): boolean {
  return !v.chanceCustom && !v.waitCustom && hasEstimatedPart(v);
}

/** At least one shown value comes from the estimate (e.g. a custom red chance with an estimated wait). */
export function hasEstimatedPart(v: LightValues): boolean {
  return Boolean(v.chanceEstimated || v.waitEstimated);
}

/** "Red ~40% · 30 s" (defaults), "Red ~70% · 38 s · est." (estimated, fully or in part), or "Red 80% · 45 s" (custom). */
export function lightSummary(v: LightValues): string {
  const chance = `Red ${v.chanceCustom ? '' : '~'}${v.chancePct}%`;
  const base = v.waitS === undefined ? chance : `${chance} · ${v.waitS} s`;
  return hasEstimatedPart(v) ? `${base} · est.` : base;
}

export function sameLightValues(a?: LightValues, b?: LightValues): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.chancePct === b.chancePct &&
      a.chanceCustom === b.chanceCustom &&
      a.waitS === b.waitS &&
      a.waitCustom === b.waitCustom &&
      Boolean(a.chanceEstimated) === Boolean(b.chanceEstimated) &&
      Boolean(a.waitEstimated) === Boolean(b.waitEstimated))
  );
}

export function sameEstimate(a?: SignalEstimate, b?: SignalEstimate): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.redChance !== b.redChance || a.waitS !== b.waitS) return false;
  if (a.basis.length !== b.basis.length || a.basis.some((x, i) => x !== b.basis[i])) return false;
  const sa = a.sources ?? [];
  const sb = b.sources ?? [];
  return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
}

/** Pick the matching traffic control for a light cue (same key, nearest along the route). */
export function controlForCue(
  cue: Pick<DrivingCue, 'controlKey' | 'atDistanceM' | 'endDistanceM'>,
  lightsByKey: ReadonlyMap<string, readonly TrafficControl[]>,
): TrafficControl | undefined {
  if (!cue.controlKey) return undefined;
  const candidates = lightsByKey.get(cue.controlKey);
  if (!candidates || candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const refM = cue.endDistanceM ?? cue.atDistanceM;
  let best = candidates[0];
  let bestDist = Math.abs(best.distanceM - refM);
  for (let i = 1; i < candidates.length; i++) {
    const d = Math.abs(candidates[i].distanceM - refM);
    if (d < bestDist) {
      best = candidates[i];
      bestDist = d;
    }
  }
  return best;
}

/** True when the route turns right at or right beside this traffic control. */
export function isRightTurnAtControl(control: Pick<TrafficControl, 'distanceM'>, maneuvers?: readonly Maneuver[]): boolean {
  if (!maneuvers?.length) return false;
  let best: Maneuver | undefined;
  let bestDist = Infinity;
  for (const m of maneuvers) {
    if (m.type === 'depart' || m.type === 'arrive' || m.type === 'waypoint') continue;
    const d = Math.abs(m.distanceM - control.distanceM);
    if (d <= CONTROL_MANEUVER_RADIUS_M && d < bestDist) {
      best = m;
      bestDist = d;
    }
  }
  return best?.type === 'turn-right' || best?.type === 'sharp-right';
}

/** Number of distinct per-light settings (a light with both a chance and a wait counts once). */
export function overrideCount(s: SignalSettings): number {
  return new Set([...Object.keys(s.overrides), ...Object.keys(s.waitOverrides ?? {})]).size;
}

/** Official Mapillary dotcompass mark (from Mapillary press kit, #05cb63 + #ffffff). */
export function MapillaryMark() {
  return (
    <svg viewBox="20 20 120 120" width="13" height="13" className="mapillary-mark" aria-hidden="true">
      <circle cx="80" cy="80" r="60" fill="#05cb63" />
      <path
        fill="#ffffff"
        d="M76.02 90.97 C74.94 90.42 74.67 89.47 75.25 88.44 C75.54 87.92 76.18 86.88 76.70 86.04 C77.42 84.88 78.46 84.88 79.05 85.22 C79.63 85.56 87.95 89.94 88.49 90.24 C89.76 90.94 91.63 89.33 90.79 87.93 C90.39 87.26 86.89 80.87 85.77 78.76 C85.27 77.80 85.40 76.94 86.53 76.36 C87.09 76.08 88.09 75.49 88.96 74.96 C89.85 74.42 91.03 74.83 91.51 75.63 C91.98 76.43 106.18 102.58 106.63 103.39 C107.53 105.00 105.78 106.73 104.13 105.83 C103.30 105.39 77.10 91.52 76.02 90.97 Z M48.35 76.35 C46.96 75.59 47.21 73.63 48.97 73.13 C50.46 72.70 62.58 68.64 66.24 67.41 C66.90 67.19 67.42 66.68 67.64 66.03 C68.89 62.37 73.06 50.14 73.52 48.77 C74.07 47.15 76.07 47.15 76.88 48.71 C77.17 49.26 88.14 69.14 88.52 69.98 C88.90 70.82 88.65 71.76 87.79 72.30 C86.92 72.83 85.51 73.64 85.02 73.94 C84.13 74.50 83.28 74.11 82.87 73.26 C82.47 72.40 79.34 66.88 78.06 64.53 C77.43 63.36 75.50 62.91 74.86 64.81 C74.39 66.18 73.30 69.37 72.74 71.03 C72.52 71.67 71.97 72.22 71.33 72.43 C69.74 72.96 66.71 73.96 64.94 74.54 C63.68 74.96 63.07 76.89 64.77 77.71 C65.12 77.88 72.79 81.99 73.58 82.36 C74.37 82.74 74.81 83.83 74.35 84.60 C73.72 85.65 72.91 86.98 72.62 87.41 C72.11 88.16 71.11 88.41 70.27 87.97 C69.43 87.52 48.85 76.62 48.35 76.35 Z"
      />
    </svg>
  );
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
  /** Active intersection estimate (undefined when smartDefaults is off or unavailable). */
  estimate?: SignalEstimate;
  /** True when turnOnRed === 'prohibited' and the route turns right here. */
  noTurnOnRed?: boolean;
  /** Suppress the inline "No turn on red" note when the caller renders it next to the chip. */
  hideTurnOnRedNote?: boolean;
}

export function LightEditor({
  controlKey,
  values,
  name,
  onChance,
  onWait,
  sharedWith = 0,
  firstInputRef,
  compact = false,
  estimate,
  noTurnOnRed = false,
  hideTurnOnRedNote = false,
}: LightEditorProps) {
  const chanceId = useId();
  const waitId = useId();
  const chanceRef = useRef<HTMLInputElement | null>(null);
  const waitRef = useRef<HTMLInputElement | null>(null);
  const showWait = values.waitS !== undefined && Boolean(onWait);
  const hasEstimate = Boolean(estimate && Number.isFinite(estimate.redChance) && Number.isFinite(estimate.waitS));
  const hasCustom = values.chanceCustom || values.waitCustom;
  const sources = estimate?.sources ?? [];
  const hasMapillary = hasEstimate && sources.includes('mapillary');
  const hasCityRule = hasEstimate && sources.includes('city-rule');

  const setChanceRef = (el: HTMLInputElement | null) => {
    chanceRef.current = el;
    if (typeof firstInputRef === 'function') firstInputRef(el);
    else if (firstInputRef) firstInputRef.current = el;
  };

  const resetToEstimate = () => {
    if (values.chanceCustom) onChance(controlKey, undefined);
    if (values.waitCustom) onWait?.(controlKey, undefined);
    chanceRef.current?.focus();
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
        {!hasEstimate && (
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
        )}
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
          {!hasEstimate && (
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
          )}
        </div>
      )}
      {hasEstimate && (
        <div className="light-editor-estimate stack">
          <div className="light-editor-meta">
            {estimate!.basis.length > 0 && <span className="subtle light-editor-basis">{estimate!.basis.join(' · ')}</span>}
            {hasMapillary && (
              <span className="subtle light-editor-source">
                Sign data ©{' '}
                <a href="https://www.mapillary.com" target="_blank" rel="noopener noreferrer" className="mapillary-credit-link">
                  <MapillaryMark />
                  <span>Mapillary</span>
                </a>
              </span>
            )}
            {hasCityRule && <span className="badge info light-editor-city-rule">NYC rule</span>}
          </div>
          <div className="row wrap gap-xs">
            <button
              type="button"
              className="btn sm ghost"
              disabled={!hasCustom}
              aria-label={`Use estimate for ${name}`}
              onClick={resetToEstimate}
            >
              Use estimate
            </button>
          </div>
        </div>
      )}
      {noTurnOnRed && !hideTurnOnRedNote && <span className="badge warn light-editor-ntor">No turn on red</span>}
      {sharedWith > 0 && (
        <p className="subtle light-editor-shared">
          Shared with {sharedWith} nearby {sharedWith === 1 ? 'light' : 'lights'}: they are too close together to set apart.
        </p>
      )}
    </div>
  );
}
