/**
 * Traffic-control markers (stop signs, lights, yield signs) and their inline light editor popups (moved out of RouteMap.tsx).
 */
import L from 'leaflet';
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Marker, Popup, Tooltip } from 'react-leaflet';
import { CONTROL_MANEUVER_RADIUS_M, isLight, signalKey } from '../../shared/signals';
import type { DrivingCue, Maneuver, SignalSettings, TrafficControl } from '../../shared/types';
import {
  isEstimatedValues,
  LightEditor,
  lightSummary,
  lightValues,
  sameEstimate,
  sameLightValues,
  type LightValues,
} from '../plan/LightEditor';
import { controlMarkerKey, isFiniteLatLng, selectControlsForDisplay } from './geometry';
import { CONTROL_NAME, controlIcon } from './mapIcons';
import { PopupRoom, useMarkerTitle, useViewport } from './mapShared';

/** Lights within this distance (m) of each other that share one key are the "same" light. */
const SAME_LIGHT_M = 25;

interface IndexedManeuver {
  distanceM: number;
  rightTurn: boolean;
  index: number;
}

function buildRightTurnSet(controls: readonly TrafficControl[], maneuvers?: readonly Maneuver[]): Set<TrafficControl> {
  const out = new Set<TrafficControl>();
  if (!maneuvers?.length) return out;
  const relevant: IndexedManeuver[] = [];
  for (let i = 0; i < maneuvers.length; i++) {
    const m = maneuvers[i];
    if (m.type === 'depart' || m.type === 'arrive' || m.type === 'waypoint' || !Number.isFinite(m.distanceM)) continue;
    relevant.push({
      distanceM: m.distanceM,
      rightTurn: m.type === 'turn-right' || m.type === 'sharp-right',
      index: i,
    });
  }
  if (relevant.length === 0) return out;
  relevant.sort((a, b) => a.distanceM - b.distanceM || a.index - b.index);

  for (const c of controls) {
    if (!isLight(c.kind) || c.turnOnRed !== 'prohibited' || !Number.isFinite(c.distanceM)) continue;
    const target = c.distanceM;
    const loBound = target - CONTROL_MANEUVER_RADIUS_M;
    const hiBound = target + CONTROL_MANEUVER_RADIUS_M;
    let lo = 0;
    let hi = relevant.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (relevant[mid].distanceM < loBound) lo = mid + 1;
      else hi = mid;
    }
    let best: IndexedManeuver | undefined;
    let bestDist = Infinity;
    for (let i = lo; i < relevant.length && relevant[i].distanceM <= hiBound; i++) {
      const m = relevant[i];
      const d = Math.abs(m.distanceM - target);
      if (d < bestDist || (d === bestDist && m.index < (best?.index ?? Infinity))) {
        best = m;
        bestDist = d;
      }
    }
    if (best?.rightTurn) out.add(c);
  }
  return out;
}

export function ControlMarkers({
  routeId,
  controls,
  maneuvers,
  cues,
  signals,
  onCueClick,
  onSignalOverride,
  onSignalWaitOverride,
}: {
  routeId: string;
  controls: TrafficControl[];
  maneuvers?: Maneuver[];
  cues: DrivingCue[];
  signals: SignalSettings;
  onCueClick?: (cueId: string) => void;
  onSignalOverride: (key: string, redChance: number | undefined) => void;
  onSignalWaitOverride: (key: string, waitS: number | undefined) => void;
}) {
  const view = useViewport();
  // The marker whose popup is open stays drawn through pans/zooms (autopan included).
  const [openKey, setOpenKey] = useState<string | undefined>();
  const onPopup = useCallback((key: string, open: boolean) => setOpenKey((k) => (open ? key : k === key ? undefined : k)), []);

  const displayed = useMemo(
    () =>
      selectControlsForDisplay(
        controls,
        view.zoom,
        view.bounds,
        undefined,
        undefined,
        openKey ? (c) => controlMarkerKey(routeId, c) === openKey : undefined,
      ),
    [controls, view.zoom, view.bounds, openKey, routeId],
  );

  const rightTurnControls = useMemo(() => buildRightTurnSet(controls, maneuvers), [controls, maneuvers]);

  // Lights per key over the whole route (one ~11 m key can cover two separate lights).
  const lightsByKey = useMemo(() => {
    const m = new Map<string, TrafficControl[]>();
    for (const c of controls) {
      if (!isLight(c.kind) || !isFiniteLatLng(c)) continue;
      const k = signalKey(c);
      const list = m.get(k);
      if (list) list.push(c);
      else m.set(k, [c]);
    }
    return m;
  }, [controls]);
  const cuesByKey = useMemo(() => {
    const m = new Map<string, DrivingCue[]>();
    for (const cue of cues) {
      if (!cue.controlKey) continue;
      const list = m.get(cue.controlKey);
      if (list) list.push(cue);
      else m.set(cue.controlKey, [cue]);
    }
    return m;
  }, [cues]);
  // Looked up on click, so re-plans that renumber cue ids do not re-render every light marker.
  const cuesByKeyRef = useRef(cuesByKey);
  cuesByKeyRef.current = cuesByKey;
  const onCueClickRef = useRef(onCueClick);
  onCueClickRef.current = onCueClick;
  const showCue = useCallback((key: string, distanceM: number) => {
    const cue = nearestCue(cuesByKeyRef.current.get(key), distanceM);
    if (cue) onCueClickRef.current?.(cue.id);
  }, []);

  return (
    <>
      {displayed.map((c) => {
        const light = isLight(c.kind);
        const key = light ? signalKey(c) : '';
        const activeEstimate = light && signals.smartDefaults ? c.estimate : undefined;
        const values = light ? lightValues(key, c.kind, signals, activeEstimate) : undefined;
        const noTurnOnRed = rightTurnControls.has(c);
        // Other, separate lights on this route that the same key (setting) covers.
        const sharedWith = light ? (lightsByKey.get(key) ?? []).filter((o) => o !== c && Math.abs(o.distanceM - c.distanceM) > SAME_LIGHT_M).length : 0;
        // "Show in cue list" goes to the cue for THIS light: the nearest one with the same key.
        const hasCue = light && Boolean(onCueClick) && cuesByKey.has(key);
        const markerKey = controlMarkerKey(routeId, c);
        return (
          <ControlMarker
            key={markerKey}
            markerKey={markerKey}
            popupOpen={openKey === markerKey}
            control={c}
            signalKeyValue={key}
            values={values}
            smartDefaults={signals.smartDefaults}
            noTurnOnRed={noTurnOnRed}
            sharedWith={sharedWith}
            hasCue={hasCue}
            onShowCue={showCue}
            onSignalOverride={onSignalOverride}
            onSignalWaitOverride={onSignalWaitOverride}
            onPopup={onPopup}
          />
        );
      })}
    </>
  );
}

function nearestCue(list: DrivingCue[] | undefined, distanceM: number): DrivingCue | undefined {
  let best: DrivingCue | undefined;
  for (const c of list ?? []) if (!best || Math.abs(c.atDistanceM - distanceM) < Math.abs(best.atDistanceM - distanceM)) best = c;
  return best;
}

const sameControl = (a: TrafficControl, b: TrafficControl) =>
  a === b ||
  (a.kind === b.kind &&
    a.lat === b.lat &&
    a.lng === b.lng &&
    a.distanceM === b.distanceM &&
    a.crossStreet === b.crossStreet &&
    a.turnOnRed === b.turnOnRed &&
    sameEstimate(a.estimate, b.estimate));

interface ControlMarkerProps {
  markerKey: string;
  popupOpen: boolean;
  control: TrafficControl;
  signalKeyValue: string;
  values?: LightValues;
  smartDefaults: boolean;
  noTurnOnRed: boolean;
  sharedWith: number;
  hasCue: boolean;
  onShowCue: (signalKey: string, distanceM: number) => void;
  onSignalOverride: (key: string, redChance: number | undefined) => void;
  onSignalWaitOverride: (key: string, waitS: number | undefined) => void;
  onPopup: (key: string, open: boolean) => void;
}

/** One control marker; re-renders only when this control's own settings or popup state change. */
const ControlMarker = memo(
  function ControlMarker({
    markerKey,
    popupOpen,
    control: c,
    signalKeyValue,
    values,
    smartDefaults,
    noTurnOnRed,
    sharedWith,
    hasCue,
    onShowCue,
    onSignalOverride,
    onSignalWaitOverride,
    onPopup,
  }: ControlMarkerProps) {
    const room = useContext(PopupRoom);
    const markerRef = useRef<L.Marker | null>(null);
    const position = useMemo<[number, number]>(() => [c.lat, c.lng], [c.lat, c.lng]);
    const label = CONTROL_NAME[c.kind];
    const where = c.crossStreet ? ` at ${c.crossStreet}` : '';
    const custom = Boolean(values && (values.chanceCustom || values.waitCustom));
    const estimated = Boolean(values && isEstimatedValues(values));
    const status = values ? `${lightSummary(values)}${custom ? ' (custom)' : ''}` : '';
    const title = `${label}${where}${values ? ` · ${status}` : ''}`;
    useMarkerTitle(markerRef, title);

    useEffect(() => {
      if (popupOpen) markerRef.current?.getPopup()?.update();
    }, [popupOpen]);

    const handlers = useMemo<L.LeafletEventHandlerFnMap>(
      () => ({
        popupopen: () => onPopup(markerKey, true),
        popupclose: () => onPopup(markerKey, false),
        // Enter on a focused marker opens the popup: move focus into it (the first field).
        keypress: (e) => {
          const key = (e as L.LeafletKeyboardEvent).originalEvent;
          if (key.key !== 'Enter' && key.keyCode !== 13) return;
          window.setTimeout(() => {
            markerRef.current?.getPopup()?.getElement()?.querySelector<HTMLElement>('input, button:not([disabled])')?.focus();
          }, 0);
        },
      }),
      [onPopup, markerKey],
    );

    return (
      // Keep the sign clickable above ordinary cues (500) but below the selected cue (900) and trip pins.
      <Marker ref={markerRef} position={position} icon={controlIcon(c.kind, custom)} title={title} zIndexOffset={700} eventHandlers={handlers}>
        <Tooltip direction="top" offset={[0, -10]}>
          <strong>{label}</strong>
          {c.crossStreet ? ` · ${c.crossStreet}` : ''}
          {values ? ` · ${status}` : ''}
        </Tooltip>
        <Popup {...(room ?? { autoPanPadding: [24, 24] })} minWidth={values ? 220 : 50}>
          {popupOpen && (
            <div className="rm-popup">
              <div className="rm-popup-kind">{label}</div>
              {c.crossStreet && <strong>{c.crossStreet}</strong>}
              {values ? (
                <div className="rm-ctrl-editor">
                  <div className="rm-ctrl-status">
                    {lightSummary(values)}
                    {/* "· est." is already in the summary: no extra screen-reader text. */}
                    {(custom || !estimated) && <span className="subtle"> {custom ? '(custom)' : '(default)'}</span>}
                  </div>
                  <LightEditor
                    compact
                    controlKey={signalKeyValue}
                    values={values}
                    name={`${label}${where}`}
                    onChance={onSignalOverride}
                    onWait={onSignalWaitOverride}
                    sharedWith={sharedWith}
                    estimate={smartDefaults ? c.estimate : undefined}
                    noTurnOnRed={noTurnOnRed}
                  />
                  {hasCue && (
                    <button type="button" className="btn sm" onClick={() => onShowCue(signalKeyValue, c.distanceM)}>
                      Show in cue list
                    </button>
                  )}
                </div>
              ) : (
                <p>{c.kind === 'yield' ? 'Yields to cross traffic (~25% stop chance).' : 'Always counts as a full stop.'}</p>
              )}
            </div>
          )}
        </Popup>
      </Marker>
    );
  },
  (a, b) =>
    a.markerKey === b.markerKey &&
    a.popupOpen === b.popupOpen &&
    a.signalKeyValue === b.signalKeyValue &&
    a.smartDefaults === b.smartDefaults &&
    a.noTurnOnRed === b.noTurnOnRed &&
    a.sharedWith === b.sharedWith &&
    a.hasCue === b.hasCue &&
    a.onShowCue === b.onShowCue &&
    a.onSignalOverride === b.onSignalOverride &&
    a.onSignalWaitOverride === b.onSignalWaitOverride &&
    a.onPopup === b.onPopup &&
    sameControl(a.control, b.control) &&
    sameLightValues(a.values, b.values),
);
