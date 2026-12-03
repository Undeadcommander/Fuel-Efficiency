/**
 * WORKSTREAM C: global traffic-light and pedestrian-light red-chance settings.
 * Sliders debounce + commit on release so dragging does not re-plan on every pixel.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useAppStore } from '../../state/store';

const COMMIT_DELAY_MS = 150;

const clampPct = (n: number) => Math.round(Math.min(100, Math.max(0, n)));

interface ChanceControlProps {
  label: string;
  numberAriaLabel: string;
  valuePct: number;
  onCommit: (pct: number) => void;
  compact?: boolean;
}

function ChanceControl({ label, numberAriaLabel, valuePct, onCommit, compact = false }: ChanceControlProps) {
  const sliderId = useId();
  const [draft, setDraft] = useState(valuePct);
  const [text, setText] = useState(String(valuePct));
  const timerRef = useRef<number | undefined>(undefined);
  const lastCommittedRef = useRef(valuePct);

  useEffect(() => {
    setDraft(valuePct);
    setText(String(valuePct));
    lastCommittedRef.current = valuePct;
  }, [valuePct]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const commitNow = (pct: number) => {
    window.clearTimeout(timerRef.current);
    const next = clampPct(pct);
    setDraft(next);
    setText(String(next));
    if (next !== lastCommittedRef.current) {
      lastCommittedRef.current = next;
      onCommit(next);
    }
  };

  const scheduleCommit = (pct: number) => {
    const next = clampPct(pct);
    setDraft(next);
    setText(String(next));
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => commitNow(next), COMMIT_DELAY_MS);
  };

  return (
    <div className={`signal-control ${compact ? 'is-compact' : ''}`}>
      <div className="signal-control-head">
        <label htmlFor={sliderId} className="signal-control-label">
          {label}: <strong>{draft}%</strong>
        </label>
        <div className="signal-number-wrap">
          <input
            type="number"
            className="input signal-number"
            min={0}
            max={100}
            step={5}
            value={text}
            aria-label={numberAriaLabel}
            onChange={(e) => {
              const raw = e.target.value;
              setText(raw);
              if (raw.trim() === '') return;
              const n = Number(raw);
              if (Number.isFinite(n)) commitNow(n);
            }}
            onBlur={() => setText(String(draft))}
          />
          <span className="subtle signal-pct" aria-hidden>
            %
          </span>
        </div>
      </div>
      <input
        id={sliderId}
        type="range"
        className="signal-range"
        min={0}
        max={100}
        step={5}
        value={draft}
        aria-valuetext={`${draft}%`}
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
  const signals = useAppStore((s) => s.signals);
  const setSignalChances = useAppStore((s) => s.setSignalChances);
  const clearSignalOverrides = useAppStore((s) => s.clearSignalOverrides);

  const redPct = Math.round(signals.redChance * 100);
  const pedPct = Math.round(signals.pedestrianRedChance * 100);
  const overrideCount = Object.keys(signals.overrides).length;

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
          <button
            type="button"
            className="btn sm"
            disabled={overrideCount === 0}
            onClick={clearSignalOverrides}
          >
            Reset per-light settings
          </button>
        </div>
      </div>

      <div className="signal-controls-grid">
        <ChanceControl
          label="Lights are red when I arrive"
          numberAriaLabel="Lights are red percentage"
          valuePct={redPct}
          onCommit={(pct) => setSignalChances({ redChance: pct / 100 })}
        />
        <ChanceControl
          label="Pedestrian crossing lights"
          numberAriaLabel="Pedestrian crossing lights percentage"
          valuePct={pedPct}
          onCommit={(pct) => setSignalChances({ pedestrianRedChance: pct / 100 })}
          compact
        />
      </div>

      <p className="subtle signal-panel-note">
        Stop signs always count as a full stop; traffic and pedestrian lights use these chances in the MPG and time estimate.
      </p>
    </section>
  );
}
