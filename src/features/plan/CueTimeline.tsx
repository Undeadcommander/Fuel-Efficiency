/** WORKSTREAM C: driving cues grouped by mile; click to focus a cue on the map and chart. */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CueKind, DrivingCue, SignalSettings, TrafficControlKind, VehicleProfile } from '../../shared/types';
import { formatMiles, formatMph, metersToMiles } from '../../shared/units';
import { useAppStore } from '../../state/store';
import { ControlGlyph } from './ControlGlyph';
import { CONTROL_META, CUE_META, CUE_ORDER, cueColor } from './cueMeta';
import { cueSavingText } from './planFormat';

export interface CueTimelineProps {
  cues: DrivingCue[];
  vehicle?: VehicleProfile;
  activeCueId?: string;
  onSelect: (cueId: string) => void;
  signals?: SignalSettings;
  onSignalOverride?: (key: string, redChance: number | undefined) => void;
}

export function CueTimeline({ cues, vehicle, activeCueId, onSelect, signals: signalsProp, onSignalOverride }: CueTimelineProps) {
  const storeSignals = useAppStore((s) => s.signals);
  const storeSetOverride = useAppStore((s) => s.setSignalOverride);
  const signals = signalsProp ?? storeSignals;
  const setOverride = onSignalOverride ?? storeSetOverride;

  const [hidden, setHidden] = useState<Set<CueKind>>(() => new Set());
  const listRef = useRef<HTMLOListElement>(null);

  const kindsPresent = useMemo(() => CUE_ORDER.filter((k) => cues.some((c) => c.kind === k)), [cues]);
  const visible = useMemo(() => cues.filter((c) => !hidden.has(c.kind)), [cues, hidden]);
  const groups = useMemo(() => {
    const out: Array<{ mile: number; cues: DrivingCue[] }> = [];
    for (const c of visible) {
      const mile = Math.floor(metersToMiles(c.atDistanceM));
      const last = out[out.length - 1];
      if (last && last.mile === mile) last.cues.push(c);
      else out.push({ mile, cues: [c] });
    }
    return out;
  }, [visible]);

  // Bring the active cue into view when it is picked on the map or chart.
  useEffect(() => {
    if (!activeCueId || !listRef.current) return;
    const list = listRef.current;
    const el = list.querySelector<HTMLElement>(`[data-cue-id="${CSS.escape(activeCueId)}"]`);
    if (!el) return;
    // Scroll only the timeline's own scroller, never the page (the map must stay in view).
    const listBox = list.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (box.top < listBox.top || box.bottom > listBox.bottom) {
      const top = list.scrollTop + (box.top - listBox.top) - (list.clientHeight - box.height) / 2;
      if (typeof list.scrollTo === 'function') list.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      else list.scrollTop = Math.max(0, top);
    }
  }, [activeCueId]);

  const toggle = (k: CueKind) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  if (cues.length === 0) return <p className="subtle">No cues for this route.</p>;

  return (
    <div className="cue-timeline stack">
      <div className="row wrap gap-sm cue-filters" role="group" aria-label="Show cue types">
        {kindsPresent.map((k) => {
          const on = !hidden.has(k);
          const n = cues.filter((c) => c.kind === k).length;
          return (
            <button
              key={k}
              type="button"
              className={`chip cue-filter ${on ? 'on' : ''}`}
              aria-pressed={on}
              onClick={() => toggle(k)}
              style={{ ['--chip-cue' as string]: cueColor(k) }}
            >
              <span className={`cue-dot ${k}`} aria-hidden>
                {CUE_META[k].glyph}
              </span>
              {CUE_META[k].label} <span className="subtle">{n}</span>
            </button>
          );
        })}
      </div>

      {visible.length === 0 ? (
        <p className="subtle">All cue types are hidden. Turn one back on above.</p>
      ) : (
        <ol className="cue-groups" ref={listRef}>
          {groups.map((g) => (
            <li key={g.mile} className="cue-group">
              <div className="eyebrow cue-mile">{g.mile === 0 ? 'Start · mile 0' : `Mile ${g.mile}`}</div>
              <ol className="cue-list">
                {g.cues.map((c) => {
                  const active = c.id === activeCueId;
                  const saving = cueSavingText(vehicle, c.savedFuel);
                  const span = c.endDistanceM !== undefined && c.endDistanceM - c.atDistanceM >= 80 ? c.endDistanceM - c.atDistanceM : undefined;
                  return (
                    <li
                      key={c.id}
                      className={`cue-entry ${active ? 'active' : ''}`}
                      style={{ ['--item-cue' as string]: cueColor(c.kind) }}
                    >
                      <button
                        type="button"
                        data-cue-id={c.id}
                        className={`cue-item ${active ? 'active' : ''}`}
                        aria-current={active ? 'true' : undefined}
                        onClick={() => onSelect(c.id)}
                      >
                        <span className={`cue-dot ${c.kind}`} aria-hidden>
                          {c.control ? <ControlGlyph kind={c.control} /> : CUE_META[c.kind].glyph}
                        </span>
                        <span className="cue-body">
                          <span className="cue-title">{c.title}</span>
                          <span className="cue-meta subtle">
                            <span className="sr-only">
                              {CUE_META[c.kind].label} cue{c.control ? ` (${CONTROL_META[c.control].label})` : ''},{' '}
                            </span>
                            at mile {metersToMiles(c.atDistanceM).toFixed(1)}
                            {span ? ` · for ${formatMiles(span)}` : ''}
                            {c.targetSpeedMs !== undefined && c.kind !== 'stop' ? ` · ${formatMph(c.targetSpeedMs)}` : ''}
                            {saving ? <span className="badge eco cue-saving">{saving}</span> : null}
                          </span>
                          <span className="cue-detail">{c.detail}</span>
                        </span>
                      </button>
                      {c.controlKey && (
                        <LightOverrideControl
                          controlKey={c.controlKey}
                          cueTitle={c.title}
                          controlKind={c.control}
                          signals={signals}
                          onOverride={setOverride}
                        />
                      )}
                    </li>
                  );
                })}
              </ol>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function LightOverrideControl({
  controlKey,
  cueTitle,
  controlKind,
  signals,
  onOverride,
}: {
  controlKey: string;
  cueTitle: string;
  controlKind?: TrafficControlKind;
  signals: SignalSettings;
  onOverride: (key: string, redChance: number | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const inputId = useId();
  const overrideVal = signals.overrides[controlKey];
  const isCustom = overrideVal !== undefined;
  const defaultChance = controlKind === 'pedestrian-signal' ? signals.pedestrianRedChance : signals.redChance;
  const effectivePct = Math.round((isCustom ? overrideVal : defaultChance) * 100);
  const [text, setText] = useState(String(effectivePct));

  useEffect(() => {
    setText(String(effectivePct));
  }, [effectivePct]);

  return (
    <div className="cue-light-actions">
      <button
        type="button"
        className={`chip cue-light-chip ${isCustom ? 'is-custom' : ''}`}
        aria-expanded={open}
        aria-label={`Red light chance for ${cueTitle}: ${effectivePct}%${isCustom ? ' (custom)' : ''}`}
        onClick={() => setOpen((v) => !v)}
      >
        {isCustom ? `Red ${effectivePct}% · custom` : `Red ~${effectivePct}%`}
      </button>

      {open && (
        <div
          className="cue-light-editor row wrap gap-sm"
          role="group"
          aria-label={`Edit red chance for ${cueTitle}`}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setOpen(false);
          }}
        >
          <label htmlFor={inputId} className="subtle">
            Red chance (%)
          </label>
          <input
            id={inputId}
            type="number"
            className="input cue-light-input"
            min={0}
            max={100}
            step={5}
            value={text}
            onChange={(e) => {
              const raw = e.target.value;
              setText(raw);
              if (raw.trim() === '') return;
              const n = Number(raw);
              if (Number.isFinite(n)) {
                const clamped = Math.round(Math.min(100, Math.max(0, n)));
                onOverride(controlKey, clamped / 100);
              }
            }}
            onBlur={() => setText(String(effectivePct))}
          />
          <button
            type="button"
            className="btn sm ghost"
            disabled={!isCustom}
            onClick={() => {
              onOverride(controlKey, undefined);
              setOpen(false);
            }}
          >
            Use default
          </button>
          <button type="button" className="btn sm" onClick={() => setOpen(false)}>
            Done
          </button>
        </div>
      )}
    </div>
  );
}
