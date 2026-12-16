/**
 * WORKSTREAM C: global traffic-light settings: red chance, pedestrian-light chance and the
 * typical wait at a red. Sliders debounce + commit on release, and number fields commit
 * after a typing pause or on Enter/blur, so neither re-plans on every pixel or keystroke.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { rangeFill } from '../../shared/rangeFill';
import { RED_WAIT_RANGE_S } from '../../shared/signals';
import { useAppStore } from '../../state/store';
import { DraftNumberInput } from './DraftNumberInput';
import { overrideCount as countOverrides } from './LightEditor';

const COMMIT_DELAY_MS = 150;
/** Pause in typing before a number field commits (Enter or leaving the field commits at once). */
export const TYPING_COMMIT_DELAY_MS = 700;

interface RangeControlProps {
  label: string;
  sublabel?: string;
  numberAriaLabel: string;
  value: number;
  unit: '%' | 's';
  /** The slider covers the common range; the number field accepts the full range. */
  sliderMax: number;
  inputMax: number;
  onCommit: (n: number) => void;
  compact?: boolean;
}

const unitText = (n: number, unit: '%' | 's') => (unit === '%' ? `${n}%` : `${n} s`);

function RangeControl({ label, sublabel, numberAriaLabel, value, unit, sliderMax, inputMax, onCommit, compact = false }: RangeControlProps) {
  const sliderId = useId();
  const [draft, setDraft] = useState(value);
  const timerRef = useRef<number | undefined>(undefined);
  const lastCommittedRef = useRef(value);

  useEffect(() => {
    setDraft(value);
    lastCommittedRef.current = value;
  }, [value]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const clamp = (n: number) => Math.round(Math.min(inputMax, Math.max(0, n)));

  const commitNow = (n: number) => {
    window.clearTimeout(timerRef.current);
    const next = clamp(n);
    setDraft(next);
    if (next !== lastCommittedRef.current) {
      lastCommittedRef.current = next;
      onCommit(next);
    }
  };

  const scheduleCommit = (n: number) => {
    const next = clamp(n);
    setDraft(next);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => commitNow(next), COMMIT_DELAY_MS);
  };

  return (
    <div className={`signal-control ${compact ? 'is-compact' : ''}`}>
      <div className="signal-control-head">
        <label htmlFor={sliderId} className="signal-control-label">
          {label}
          {sublabel ? <span className="subtle"> ({sublabel})</span> : null}: <strong>{unitText(draft, unit)}</strong>
        </label>
        <div className="signal-number-wrap">
          <DraftNumberInput
            className="input signal-number"
            min={0}
            max={inputMax}
            step={5}
            value={draft}
            revertValue={value}
            aria-label={numberAriaLabel}
            debounceMs={TYPING_COMMIT_DELAY_MS}
            onDraft={setDraft}
            onCommit={commitNow}
          />
          <span className="subtle signal-pct" aria-hidden>
            {unit}
          </span>
        </div>
      </div>
      <input
        id={sliderId}
        type="range"
        className="range signal-range"
        min={0}
        max={sliderMax}
        step={5}
        value={Math.min(sliderMax, draft)}
        style={rangeFill(Math.min(sliderMax, draft), 0, sliderMax)}
        aria-valuetext={unitText(draft, unit)}
        onChange={(e) => scheduleCommit(Number(e.target.value))}
        onPointerUp={() => commitNow(draft)}
        onMouseUp={() => commitNow(draft)}
        onKeyUp={() => commitNow(draft)}
        onBlur={() => commitNow(draft)}
      />
    </div>
  );
}

export function SignalSettingsPanel() {
  const smartSwitchId = useId();
  const signals = useAppStore((s) => s.signals);
  const setSignalChances = useAppStore((s) => s.setSignalChances);
  const clearSignalOverrides = useAppStore((s) => s.clearSignalOverrides);

  const redPct = Math.round(signals.redChance * 100);
  const pedPct = Math.round(signals.pedestrianRedChance * 100);
  const waitS = Math.round(signals.redWaitS);
  const overrideCount = countOverrides(signals);
  const smartOn = signals.smartDefaults;
  const fallbackSublabel = smartOn ? 'default for lights without an estimate' : undefined;

  return (
    <section className="panel signal-panel stack" aria-labelledby="signal-settings-h">
      <div className="row between wrap gap-sm">
        <h3 id="signal-settings-h" className="signal-panel-title">
          Traffic lights
        </h3>
        <div className="row wrap gap-sm">
          <span className={overrideCount > 0 ? 'badge info' : 'subtle'}>
            {overrideCount === 0
              ? 'No per-light overrides'
              : `${overrideCount} per-light ${overrideCount === 1 ? 'override' : 'overrides'}`}
          </span>
          <button type="button" className="btn sm" disabled={overrideCount === 0} onClick={clearSignalOverrides}>
            Reset per-light settings
          </button>
        </div>
      </div>

      <div className="signal-smart-row">
        <label htmlFor={smartSwitchId} className="signal-switch">
          <input
            id={smartSwitchId}
            type="checkbox"
            role="switch"
            className="signal-switch-input"
            checked={smartOn}
            onChange={(e) => setSignalChances({ smartDefaults: e.target.checked })}
          />
          <span className="signal-switch-track" aria-hidden>
            <span className="signal-switch-thumb" />
          </span>
          <span className="signal-switch-text">Estimate each light from road type and time of day</span>
        </label>
        <p className="subtle signal-panel-note">
          {smartOn
            ? 'Each light uses an intersection estimate (road types, turns, spacing, and time of day). The defaults below apply only to lights without an estimate.'
            : 'Using the global defaults below for every traffic light unless overridden per light.'}
        </p>
      </div>

      <div className="signal-controls-grid">
        <RangeControl
          label="Lights are red when I arrive"
          sublabel={fallbackSublabel}
          numberAriaLabel="Lights are red percentage"
          value={redPct}
          unit="%"
          sliderMax={100}
          inputMax={100}
          onCommit={(pct) => setSignalChances({ redChance: pct / 100 })}
        />
        <RangeControl
          label="Typical wait at a red light"
          sublabel={fallbackSublabel}
          numberAriaLabel="Typical wait at a red light, seconds"
          value={waitS}
          unit="s"
          sliderMax={180}
          inputMax={RED_WAIT_RANGE_S.max}
          onCommit={(s) => setSignalChances({ redWaitS: s })}
        />
        <RangeControl
          label="Pedestrian crossing lights"
          sublabel={fallbackSublabel}
          numberAriaLabel="Pedestrian crossing lights percentage"
          value={pedPct}
          unit="%"
          sliderMax={100}
          inputMax={100}
          onCommit={(pct) => setSignalChances({ pedestrianRedChance: pct / 100 })}
          compact
        />
      </div>

      <p className="subtle signal-panel-note">
        Stop signs always count as a full stop; traffic and pedestrian lights use these chances, and red lights this wait, in the MPG and
        time estimate. Set a single light from its chip in the cue list or its marker on the map.
      </p>
    </section>
  );
}
