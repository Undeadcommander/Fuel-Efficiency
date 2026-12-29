/**
 * Driving-cue markers and active-cue panning (moved out of RouteMap.tsx).
 */
import L from 'leaflet';
import { memo, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { Marker, Popup, useMap } from 'react-leaflet';
import { formatMph } from '../../shared/units';
import type { DrivingCue } from '../../shared/types';
import { selectCuesForDisplay, stableCueKeys } from './geometry';
import { prefersReducedMotion } from './mapEnv';
import { CUE_GLYPH, CUE_NAME, cueIcon } from './mapIcons';
import { PopupRoom, settleIfStopped, useMarkerTitle, useViewport } from './mapShared';

/** On a route already colored by what to do (modeBands), cue markers only help once zoomed in on a stretch. */
export const BANDS_CUE_ZOOM = 12.5;

export function CueMarkers({
  cues,
  activeCueId,
  onCueClick,
  minZoom,
  shift,
}: {
  cues: DrivingCue[];
  activeCueId?: string;
  onCueClick?: (id: string) => void;
  /** Below this zoom only the active cue is drawn. */
  minZoom: number;
  /** Under floating cards: how far the middle of the map is from the middle of its open part. */
  shift?: L.Point;
}) {
  const map = useMap();
  const view = useViewport();
  const refs = useRef(new Map<string, L.Marker>());
  const active = cues.find((c) => c.id === activeCueId);

  // A long route has thousands of cues; draw a thinned, viewport-aware subset (the active cue always).
  const displayed = useMemo(
    () => (view.zoom < minZoom ? cues.filter((c) => c.id === activeCueId) : selectCuesForDisplay(cues, view.zoom, view.bounds, activeCueId)),
    [cues, view.zoom, view.bounds, activeCueId, minZoom],
  );
  const keys = useMemo(() => {
    const k = stableCueKeys(cues);
    return new Map(cues.map((c, i) => [c, k[i]] as const));
  }, [cues]);
  const register = useCallback((id: string, m: L.Marker | null) => {
    if (m) refs.current.set(id, m);
    else if (refs.current.get(id)) refs.current.delete(id);
  }, []);

  useEffect(() => {
    if (!active) return;
    const currentZoom = map.getZoom();
    const zoom = Math.max(currentZoom, 13);
    const at = L.latLng(active.lat, active.lng);
    /** The map's middle that puts the cue in the middle of what is not covered. */
    const target = shift ? map.unproject(map.project(at, zoom).add(shift), zoom) : at;
    // Open the popup when the move ends (not on a fixed timer); a fallback timer covers a move that never fires.
    let opened = false;
    const timers: number[] = [];
    const open = () => {
      if (opened) return;
      const m = refs.current.get(active.id);
      if (!m) return;
      opened = true;
      m.openPopup();
    };
    const onEnd = () => {
      open();
      if (!opened) timers.push(window.setTimeout(open, 60));
    };
    map.once('moveend', onEnd);
    // Once the user moves the map (or recenters it) the view is theirs: a popup now would pull it back here.
    const el = map.getContainer();
    const theirs = () => {
      opened = true;
    };
    const taking = ['pointerdown', 'wheel', 'keydown'] as const;
    for (const type of taking) el.addEventListener(type, theirs, { passive: true });
    if (prefersReducedMotion()) {
      timers.push(window.setTimeout(open, 700));
      map.setView(target, zoom, { animate: false });
    } else {
      const size = map.getSize();
      const inView = size.x > 0 && size.y > 0 && map.getBounds().contains(at);
      if (currentZoom >= 13 && inView) {
        // Already zoomed in and visible: pan smoothly without a zoom-out/zoom-in fly arc.
        timers.push(window.setTimeout(open, 700));
        map.panTo(target, { animate: true, duration: 0.35 });
      } else {
        const zoomDiff = Math.abs(zoom - currentZoom);
        const duration = Math.min(0.95, Math.max(0.55, 0.5 + zoomDiff * 0.08));
        timers.push(window.setTimeout(open, Math.round(duration * 1000) + 300));
        map.flyTo(target, zoom, { duration });
        settleIfStopped(map);
      }
    }
    return () => {
      map.off('moveend', onEnd);
      for (const type of taking) el.removeEventListener(type, theirs);
      timers.forEach((t) => window.clearTimeout(t));
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Re-run only when active?.id changes so viewport shifts or rerenders do not re-pan.
  }, [active?.id]);

  return (
    <>
      {displayed.map((c) => (
        <CueMarker key={keys.get(c)} cue={c} active={c.id === activeCueId} onCueClick={onCueClick} register={register} />
      ))}
    </>
  );
}

const sameCue = (a: DrivingCue, b: DrivingCue) =>
  a === b ||
  (a.id === b.id &&
    a.kind === b.kind &&
    a.lat === b.lat &&
    a.lng === b.lng &&
    a.title === b.title &&
    a.detail === b.detail &&
    a.targetSpeedMs === b.targetSpeedMs);

/**
 * One cue marker. Memoized on the cue's content so a re-plan (new cue objects, same cues)
 * does not touch Leaflet: stable position and handlers mean no setLatLng / off+on churn.
 * Not a tab stop: hundreds of them would trap keyboard users; the cue list is the keyboard path.
 */
const CueMarker = memo(
  function CueMarker({
    cue: c,
    active,
    onCueClick,
    register,
  }: {
    cue: DrivingCue;
    active: boolean;
    onCueClick?: (id: string) => void;
    register: (id: string, m: L.Marker | null) => void;
  }) {
    const room = useContext(PopupRoom);
    const markerRef = useRef<L.Marker | null>(null);
    const position = useMemo<[number, number]>(() => [c.lat, c.lng], [c.lat, c.lng]);
    const handlers = useMemo(() => (onCueClick ? { click: () => onCueClick(c.id) } : undefined), [onCueClick, c.id]);
    const setRef = useCallback(
      (m: L.Marker | null) => {
        markerRef.current = m;
        register(c.id, m);
      },
      [register, c.id],
    );
    const title = `${CUE_NAME[c.kind]}: ${c.title}`;
    useMarkerTitle(markerRef, title);
    return (
      <Marker
        position={position}
        icon={cueIcon(c.kind, active)}
        title={title}
        keyboard={false}
        zIndexOffset={active ? 900 : 500}
        ref={setRef}
        eventHandlers={handlers}
      >
        <Popup {...room}>
          <div className="rm-popup">
            <div className="rm-popup-kind">
              <span className={`rm-cue rm-cue--${c.kind} rm-cue--legend`} aria-hidden>
                {CUE_GLYPH[c.kind]}
              </span>
              {CUE_NAME[c.kind]}
              {c.targetSpeedMs ? <span className="subtle"> · target {formatMph(c.targetSpeedMs)}</span> : null}
            </div>
            <strong>{c.title}</strong>
            <p>{c.detail}</p>
          </div>
        </Popup>
      </Marker>
    );
  },
  (a, b) => a.active === b.active && a.onCueClick === b.onCueClick && a.register === b.register && sameCue(a.cue, b.cue),
);
