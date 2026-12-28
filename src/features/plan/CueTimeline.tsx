/**
 * WORKSTREAM C: driving cues in the drive's named stretches (or by mile without them); click to focus a cue on the map
 * and chart.
 */
import { scrollToRow } from './scrollToRow';
import { Fragment, memo, type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { validControls } from '../../engine/cues/features';
import { isLight, signalKey } from '../../shared/signals';
import type { CueKind, DrivingCue, RouteCandidate, SignalEstimate, SignalSettings, TrafficControl, VehicleProfile } from '../../shared/types';
import { formatMiles, formatMph, metersToMiles } from '../../shared/units';
import { ChevronDown } from '../../shell/icons';
import { useAppStore } from '../../state/store';
import { ControlGlyph } from './ControlGlyph';
import { CONTROL_META, CUE_META, CUE_ORDER, cueColor } from './cueMeta';
import { roadKey, stableCueKeys } from '../map/geometry';
import { prefersReducedMotion } from '../map/mapEnv';
import {
  controlForCue,
  hasEstimatedPart,
  isEstimatedValues,
  isRightTurnAtControl,
  LightEditor,
  lightSummary,
  lightValues,
  sameEstimate,
  sameLightValues,
  type LightValues,
} from './LightEditor';
import type { Leg } from './legs';
import { cueSavingText, mileText } from './planFormat';

const CUE_PAGE_SIZE = 100;

export interface CueTimelineProps {
  cues: DrivingCue[];
  vehicle?: VehicleProfile;
  activeCueId?: string;
  onSelect: (cueId: string) => void;
  signals?: SignalSettings;
  onSignalOverride?: (key: string, redChance: number | undefined) => void;
  /** Per-light red-wait override (seconds); defaults to the app store. */
  onSignalWaitOverride?: (key: string, waitS: number | undefined) => void;
  /** Selected route for per-light estimates and turn-on-red context (defaults to app store). */
  route?: RouteCandidate;
  /** Named stretches to group by, each one collapsible (the first starts open). Without them cues are grouped by mile. */
  legs?: readonly Leg[];
  /** Something to show at the top of an open stretch (a tip for the car). */
  legNote?: (leg: Leg) => ReactNode;
}

/** The nearest ancestor that scrolls the list (the drive panel on a desktop); undefined when the page itself does. */
function scrollerOf(el: HTMLElement | null): HTMLElement | undefined {
  const panel = el?.closest<HTMLElement>('.ws-panel');
  return panel && panel.scrollHeight > panel.clientHeight && getComputedStyle(panel).overflowY !== 'visible' ? panel : undefined;
}

export function CueTimeline({
  cues,
  vehicle,
  activeCueId,
  onSelect,
  signals: signalsProp,
  onSignalOverride,
  onSignalWaitOverride,
  route: routeProp,
  legs,
  legNote,
}: CueTimelineProps) {
  const storeSignals = useAppStore((s) => s.signals);
  const storeSetOverride = useAppStore((s) => s.setSignalOverride);
  const storeSetWaitOverride = useAppStore((s) => s.setSignalWaitOverride);
  const storeRoute = useAppStore((s) => {
    const id = s.plan?.routeId ?? s.routes.selectedRouteId;
    return s.routes.scored.find((r) => r.route.id === id)?.route;
  });
  const signals = signalsProp ?? storeSignals;
  const setOverride = onSignalOverride ?? storeSetOverride;
  const setWaitOverride = onSignalWaitOverride ?? storeSetWaitOverride;
  const route = routeProp ?? storeRoute;

  const lightsByKey = useMemo(() => {
    const m = new Map<string, TrafficControl[]>();
    // Validated list: a light with a NaN/null position would make signalKey() throw.
    for (const ctrl of (route && validControls(route)) ?? []) {
      if (!isLight(ctrl.kind)) continue;
      const k = signalKey(ctrl);
      const list = m.get(k);
      if (list) list.push(ctrl);
      else m.set(k, [ctrl]);
    }
    return m;
  }, [route]);

  const [hidden, setHidden] = useState<Set<CueKind>>(() => new Set());
  // How many cues are rendered, per route: a re-plan of the same route (e.g. editing one light) hands over a new
  // cues array, and must not collapse the list back to the first page (that would unmount an open light editor).
  // By road: a traffic refresh can hand out other ids.
  const routeKey = useMemo(() => route && roadKey(route), [route]);
  const [windowState, setWindowState] = useState<{ routeKey: string | undefined; count: number }>(() => ({
    routeKey,
    count: CUE_PAGE_SIZE,
  }));
  const listRef = useRef<HTMLOListElement>(null);
  const loadMoreRef = useRef<HTMLLIElement>(null);
  const pendingFocusIdRef = useRef<string | null>(null);

  const kindCounts = useMemo(() => {
    const counts = new Map<CueKind, number>();
    for (const c of cues) counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
    return counts;
  }, [cues]);
  const kindsPresent = useMemo(() => CUE_ORDER.filter((k) => (kindCounts.get(k) ?? 0) > 0), [kindCounts]);
  // Keyed by kind + position, not id: ids are renumbered on a re-plan, which would remount
  // an open light editor (losing focus) every time one of its edits commits.
  const keys = useMemo(() => {
    const k = stableCueKeys(cues);
    return new Map(cues.map((c, i) => [c, k[i]] as const));
  }, [cues]);
  // Which stretches are open, per route. Closed ones render no cues at all.
  const [openLegs, setOpenLegs] = useState<{ routeKey: string | undefined; ids: ReadonlySet<string> }>(() => ({ routeKey, ids: new Set(['leg-0']) }));
  const openIds = useMemo(() => (openLegs.routeKey === routeKey ? openLegs.ids : new Set(['leg-0'])), [openLegs, routeKey]);
  const legOf = useCallback((c: DrivingCue) => legs?.find((l) => c.atDistanceM < l.endM), [legs]);
  const setLeg = useCallback(
    (id: string, open: boolean) =>
      setOpenLegs((prev) => {
        const ids = new Set(prev.routeKey === routeKey ? prev.ids : ['leg-0']);
        if (open) ids.add(id);
        else ids.delete(id);
        return { routeKey, ids };
      }),
    [routeKey],
  );
  const shown = useMemo(() => cues.filter((c) => !hidden.has(c.kind)), [cues, hidden]);
  const visible = useMemo(
    () =>
      legs?.length
        ? shown.filter((c) => {
            const leg = legOf(c);
            return !leg || openIds.has(leg.id);
          })
        : shown,
    [shown, legs, legOf, openIds],
  );
  // A cue picked on the map or chart opens the stretch it is in.
  useEffect(() => {
    const cue = activeCueId ? cues.find((c) => c.id === activeCueId) : undefined;
    const leg = cue && legOf(cue);
    if (leg) setLeg(leg.id, true);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Only expand a leg when activeCueId changes so the user can collapse it again.
  }, [activeCueId]);
  const baseCount = windowState.routeKey === routeKey ? windowState.count : CUE_PAGE_SIZE;
  const activeIndex = useMemo(() => (activeCueId ? visible.findIndex((c) => c.id === activeCueId) : -1), [visible, activeCueId]);
  const effectiveCount = activeIndex >= baseCount ? activeIndex + 1 : baseCount;
  const rendered = useMemo(
    () => (visible.length <= effectiveCount ? visible : visible.slice(0, effectiveCount)),
    [visible, effectiveCount],
  );
  const remainingCount = visible.length - rendered.length;

  useEffect(() => {
    if (activeIndex >= baseCount) {
      setWindowState({ routeKey, count: activeIndex + 1 });
    }
  }, [routeKey, activeIndex, baseCount]);

  useEffect(() => {
    if (!pendingFocusIdRef.current || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-cue-id="${CSS.escape(pendingFocusIdRef.current)}"]`);
    if (el) {
      pendingFocusIdRef.current = null;
      el.focus({ preventScroll: true });
    }
  }, [effectiveCount, openIds]);

  const showMore = useCallback(() => {
    setWindowState((prev) => {
      const cur = prev.routeKey === routeKey ? prev.count : CUE_PAGE_SIZE;
      return { routeKey, count: cur + CUE_PAGE_SIZE };
    });
  }, [routeKey]);

  useEffect(() => {
    if (remainingCount <= 0 || typeof IntersectionObserver === 'undefined') return;
    const target = loadMoreRef.current;
    if (!target) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting && e.boundingClientRect.height > 0)) showMore();
      },
      { root: scrollerOf(target) ?? null, rootMargin: '200px 0px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [remainingCount, showMore]);

  const groups = useMemo(() => {
    if (legs?.length) return legs.map((leg) => ({ id: leg.id, leg, mile: 0, cues: rendered.filter((c) => legOf(c) === leg) }));
    const out: Array<{ id: string; leg?: Leg; mile: number; cues: DrivingCue[] }> = [];
    for (const c of rendered) {
      const mile = Math.floor(metersToMiles(c.atDistanceM));
      const last = out[out.length - 1];
      if (last && last.mile === mile) last.cues.push(c);
      else out.push({ id: String(mile), mile, cues: [c] });
    }
    return out;
  }, [rendered, legs, legOf]);
  /** The group the next unrendered cue belongs to: "Show more" goes at its end. */
  const moreIn = remainingCount > 0 ? (legs?.length ? legOf(visible[rendered.length])?.id : groups[groups.length - 1]?.id) : undefined;

  // Bring the active cue into view when it is picked on the map or chart.
  useEffect(() => {
    if (!activeCueId || !listRef.current) return;
    const list = listRef.current;
    const el = list.querySelector<HTMLElement>(`[data-cue-id="${CSS.escape(activeCueId)}"]`);
    const scroller = scrollerOf(list);
    // A phone's sheet at its lowest shows only its title (Sheet.tsx).
    if (!el || !scroller || scroller.dataset.sheet === 'peek') return;
    const view = scroller.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (box.top < view.top || box.bottom > view.bottom) {
      const far = Math.max(view.top - box.bottom, box.top - view.bottom) > scroller.clientHeight;
      if (far) return scrollToRow(scroller, el); // a glide would end where the row was thought to be
      const top = scroller.scrollTop + (box.top - view.top) - (scroller.clientHeight - box.height) / 2;
      scroller.scrollTo?.({ top: Math.max(0, top), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }
  }, [activeCueId, openIds]);

  // Arrow keys step the selection by one cue; preventDefault keeps the page/list from scrolling instead.
  const onListKeyDown = (e: KeyboardEvent<HTMLOListElement>) => {
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const target = e.target as HTMLElement;
    if (!target.matches('button.cue-item')) return;
    e.preventDefault();
    let base = shown.findIndex((c) => c.id === activeCueId);
    if (base < 0) base = shown.findIndex((c) => c.id === target.dataset.cueId);
    if (base < 0) return;
    const next = Math.min(shown.length - 1, Math.max(0, base + (e.key === 'ArrowDown' ? 1 : -1)));
    if (next === base) return;
    const { id } = shown[next];
    const leg = legOf(shown[next]);
    if (leg && !openIds.has(leg.id)) {
      setLeg(leg.id, true);
      pendingFocusIdRef.current = id;
    }
    const at = visible.indexOf(shown[next]);
    if (at >= effectiveCount) {
      setWindowState({ routeKey, count: Math.max(effectiveCount, at + 1) });
      pendingFocusIdRef.current = id;
    }
    onSelect(id);
    listRef.current?.querySelector<HTMLElement>(`[data-cue-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  };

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
      <details className="cue-filters">
        <summary>{hidden.size ? `Showing ${shown.length} of ${cues.length} cues` : 'Filter cues'}</summary>
        <div className="row wrap gap-sm" role="group" aria-label="Show cue types">
        {kindsPresent.map((k) => {
          const on = !hidden.has(k);
          const n = kindCounts.get(k) ?? 0;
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
      </details>

      {shown.length === 0 ? (
        <p className="subtle">All cue types are hidden. Turn one back on above.</p>
      ) : (
        <ol className="cue-groups" ref={listRef} onKeyDown={onListKeyDown}>
          {groups.map((g) => {
            const open = !g.leg || openIds.has(g.leg.id);
            const { leg } = g;
            return (
              <li key={g.id} className={`cue-group ${leg ? 'is-leg' : ''}`}>
                {leg ? (
                  <button type="button" className="cue-leg" aria-expanded={open} onClick={() => setLeg(leg.id, !open)}>
                    <span className="cue-leg-text">
                      <strong>{leg.name}</strong>
                      <span className="muted">{leg.detail}</span>
                    </span>
                    <ChevronDown />
                  </button>
                ) : (
                  <div className="eyebrow cue-mile">{g.mile === 0 ? 'Start · mile 0' : `Mile ${g.mile}`}</div>
                )}
                {open && (
                  <Fragment>
                    {leg && legNote?.(leg)}
                    <ol className="cue-list">
                      {g.cues.map((c) => {
                        const control = c.controlKey ? controlForCue(c, lightsByKey) : undefined;
                        const estimate = signals.smartDefaults ? control?.estimate : undefined;
                        const noTurnOnRed = Boolean(control?.turnOnRed === 'prohibited' && isRightTurnAtControl(control, route?.maneuvers));
                        return (
                          <CueRow
                            key={keys.get(c)}
                            cue={c}
                            active={c.id === activeCueId}
                            saving={cueSavingText(vehicle, c.savedFuel)}
                            light={c.controlKey ? lightValues(c.controlKey, c.control, signals, estimate) : undefined}
                            estimate={estimate}
                            noTurnOnRed={noTurnOnRed}
                            onSelect={onSelect}
                            onOverride={setOverride}
                            onWaitOverride={setWaitOverride}
                          />
                        );
                      })}
                      {g.id === moreIn && (
                        <li ref={loadMoreRef} className="cue-more">
                          <button type="button" className="btn sm" onClick={showMore}>
                            Show more cues ({remainingCount} remaining)
                          </button>
                        </li>
                      )}
                    </ol>
                  </Fragment>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

/** Same cue as far as the row shows it (a re-plan rebuilds every cue object). */
export const sameCueContent = (a: DrivingCue, b: DrivingCue) =>
  a === b ||
  (a.id === b.id &&
    a.kind === b.kind &&
    a.atDistanceM === b.atDistanceM &&
    a.endDistanceM === b.endDistanceM &&
    a.title === b.title &&
    a.detail === b.detail &&
    a.targetSpeedMs === b.targetSpeedMs &&
    a.control === b.control &&
    a.controlKey === b.controlKey);

interface CueRowProps {
  cue: DrivingCue;
  active: boolean;
  saving?: string;
  light?: LightValues;
  estimate?: SignalEstimate;
  noTurnOnRed: boolean;
  onSelect: (cueId: string) => void;
  onOverride: (key: string, redChance: number | undefined) => void;
  onWaitOverride: (key: string, waitS: number | undefined) => void;
}

/**
 * One cue. Memoized on content: a long route has 1,000+ rows (~19k DOM nodes) and a re-plan
 * usually changes few of them, so unchanged rows are skipped instead of re-rendered.
 */
const CueRow = memo(
  function CueRow({ cue: c, active, saving, light, estimate, noTurnOnRed, onSelect, onOverride, onWaitOverride }: CueRowProps) {
    const span = c.endDistanceM !== undefined && c.endDistanceM - c.atDistanceM >= 80 ? c.endDistanceM - c.atDistanceM : undefined;
    return (
      <li className={`cue-entry ${active ? 'active' : ''}`} style={{ ['--item-cue' as string]: cueColor(c.kind) }}>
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
            <span className="cue-head">
              <span className="cue-title">{c.title}</span>
              <span className="cue-at">{mileText(c.atDistanceM)}</span>
            </span>
            <span className="cue-detail">{c.detail}</span>
            <span className="cue-meta">
              <span className="sr-only">
                {CUE_META[c.kind].label} cue{c.control ? ` (${CONTROL_META[c.control].label})` : ''}
              </span>
              {[span ? `for ${formatMiles(span)}` : '', c.targetSpeedMs !== undefined && c.kind !== 'stop' ? formatMph(c.targetSpeedMs) : '', saving ?? '']
                .filter(Boolean)
                .map((t) => (
                  <span key={t}>{t}</span>
                ))}
            </span>
          </span>
        </button>
        {c.controlKey && light && (
          <LightChip
            controlKey={c.controlKey}
            cueTitle={c.title}
            values={light}
            estimate={estimate}
            noTurnOnRed={noTurnOnRed}
            onOverride={onOverride}
            onWaitOverride={onWaitOverride}
          />
        )}
      </li>
    );
  },
  (a, b) =>
    a.active === b.active &&
    a.saving === b.saving &&
    a.noTurnOnRed === b.noTurnOnRed &&
    a.onSelect === b.onSelect &&
    a.onOverride === b.onOverride &&
    a.onWaitOverride === b.onWaitOverride &&
    sameLightValues(a.light, b.light) &&
    sameEstimate(a.estimate, b.estimate) &&
    sameCueContent(a.cue, b.cue),
);

/** The per-light chip ("Red ~40% · 30 s" / "Red ~70% · 38 s · est.") and its inline editor. */
const LightChip = memo(
  function LightChip({
    controlKey,
    cueTitle,
    values,
    estimate,
    noTurnOnRed,
    onOverride,
    onWaitOverride,
  }: {
    controlKey: string;
    cueTitle: string;
    values: LightValues;
    estimate?: SignalEstimate;
    noTurnOnRed: boolean;
    onOverride: (key: string, redChance: number | undefined) => void;
    onWaitOverride: (key: string, waitS: number | undefined) => void;
  }) {
    const [open, setOpen] = useState(false);
    const chipRef = useRef<HTMLButtonElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const focusOnOpen = useRef(false);
    const custom = values.chanceCustom || values.waitCustom;
    const estimated = isEstimatedValues(values);
    const summary = lightSummary(values);
    const visibleText = custom ? `${summary} · custom` : summary;
    const accessibleSummary = visibleText.replace(' · est.', estimated ? ' · estimated' : ' · partly estimated');

    useEffect(() => {
      if (open && focusOnOpen.current) inputRef.current?.focus();
      focusOnOpen.current = false;
    }, [open]);

    /** Closing never strands keyboard focus on <body>: it goes back to the chip. */
    const close = () => {
      setOpen(false);
      chipRef.current?.focus();
    };

    return (
      <div className="cue-light-actions">
        <div className="row wrap gap-xs cue-light-row">
          <button
            ref={chipRef}
            type="button"
            className={`chip cue-light-chip ${custom ? 'is-custom' : estimated ? 'is-estimated' : ''}`}
            aria-expanded={open}
            aria-label={`${accessibleSummary}: light settings for ${cueTitle}`}
            onClick={(e) => {
              // Opening from the keyboard (detail 0) moves focus into the editor.
              focusOnOpen.current = !open && e.detail === 0;
              setOpen((v) => !v);
            }}
          >
            <span className={values.chanceCustom ? 'cue-light-val is-set' : 'cue-light-val'}>
              Red {values.chanceCustom ? '' : '~'}
              {values.chancePct}%
            </span>
            {values.waitS !== undefined && (
              <>
                {' · '}
                <span className={values.waitCustom ? 'cue-light-val is-set' : 'cue-light-val'}>{values.waitS} s</span>
              </>
            )}
            {/* A light can be part estimated, part custom (e.g. a custom red chance with an estimated wait). */}
            {hasEstimatedPart(values) && <span className="cue-light-tag"> · est.</span>}
            {custom && <span className="cue-light-tag"> · custom</span>}
          </button>
          {noTurnOnRed && <span className="badge warn cue-light-ntor">No turn on red</span>}
        </div>

        {open && (
          <div
            className="cue-light-editor stack"
            role="group"
            aria-label={`Edit light settings for ${cueTitle}`}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                close();
              }
            }}
          >
            <LightEditor
              controlKey={controlKey}
              values={values}
              name={cueTitle}
              onChance={onOverride}
              onWait={onWaitOverride}
              firstInputRef={inputRef}
              estimate={estimate}
              noTurnOnRed={noTurnOnRed}
              hideTurnOnRedNote
            />
            <div className="row">
              <button type="button" className="btn sm" onClick={close}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    );
  },
  (a, b) =>
    a.controlKey === b.controlKey &&
    a.cueTitle === b.cueTitle &&
    a.noTurnOnRed === b.noTurnOnRed &&
    a.onOverride === b.onOverride &&
    a.onWaitOverride === b.onWaitOverride &&
    sameLightValues(a.values, b.values) &&
    sameEstimate(a.estimate, b.estimate),
);
