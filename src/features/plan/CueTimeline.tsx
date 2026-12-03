/** WORKSTREAM C: driving cues grouped by mile; click to focus a cue on the map and chart. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CueKind, DrivingCue, VehicleProfile } from '../../shared/types';
import { formatMiles, formatMph, metersToMiles } from '../../shared/units';
import { CUE_META, CUE_ORDER, cueColor } from './cueMeta';
import { cueSavingText } from './planFormat';

export interface CueTimelineProps {
  cues: DrivingCue[];
  vehicle?: VehicleProfile;
  activeCueId?: string;
  onSelect: (cueId: string) => void;
}

export function CueTimeline({ cues, vehicle, activeCueId, onSelect }: CueTimelineProps) {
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
                    <li key={c.id}>
                      <button
                        type="button"
                        data-cue-id={c.id}
                        className={`cue-item ${active ? 'active' : ''}`}
                        aria-current={active ? 'true' : undefined}
                        onClick={() => onSelect(c.id)}
                        style={{ ['--item-cue' as string]: cueColor(c.kind) }}
                      >
                        <span className={`cue-dot ${c.kind}`} aria-hidden>
                          {CUE_META[c.kind].glyph}
                        </span>
                        <span className="cue-body">
                          <span className="cue-title">{c.title}</span>
                          <span className="cue-meta subtle">
                            <span className="sr-only">{CUE_META[c.kind].label} cue, </span>
                            at mile {metersToMiles(c.atDistanceM).toFixed(1)}
                            {span ? ` · for ${formatMiles(span)}` : ''}
                            {c.targetSpeedMs !== undefined && c.kind !== 'stop' ? ` · ${formatMph(c.targetSpeedMs)}` : ''}
                            {saving ? <span className="badge eco cue-saving">{saving}</span> : null}
                          </span>
                          <span className="cue-detail">{c.detail}</span>
                        </span>
                      </button>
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
