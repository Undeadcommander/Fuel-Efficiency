/**
 * WORKSTREAM B owns src/features/map/**. Leaflet route map.
 *
 * RouteMapProps is a contract used by workstream C (DrivePlanView): every
 * original prop keeps its meaning; new props are optional.
 *
 * - Basemap via the /api/tiles proxy (TomTom; night style in dark mode) or
 *   OpenStreetMap tiles when the server has no TomTom key.
 * - Optional TomTom traffic-flow overlay (toggle), hidden without a key; then
 *   the selected route line itself shows (simulated) traffic severity.
 * - Selected route thick, alternatives thin and clickable, traffic sections
 *   colored on the selected route, waypoint pins (draggable when
 *   onWaypointMove is given), cue markers with popups, active cue pan.
 */
import L from 'leaflet';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { MapContainer, Marker, Pane, Polyline, Popup, TileLayer, Tooltip, useMap, useMapEvents } from 'react-leaflet';
import { api } from '../../api/client';
import { formatMph, formatDuration } from '../../shared/units';
import type { CueKind, DrivingCue, LatLng, RouteCandidate, TrafficSeverity, Waypoint } from '../../shared/types';
import { boundsOf, isFiniteLatLng, sliceRoute, thinForDisplay } from './geometry';
import { prefersReducedMotion, useIsDark, useMapProviders } from './mapEnv';
import './RouteMap.css';

export interface RouteMapProps {
  /** Candidate routes to draw; the selected one is emphasized. */
  routes?: RouteCandidate[];
  selectedRouteId?: string;
  onSelectRoute?: (routeId: string) => void;
  /** Driving cues to draw as markers along the selected route. */
  cues?: DrivingCue[];
  activeCueId?: string;
  onCueClick?: (cueId: string) => void;
  waypoints?: Waypoint[];
  /** When set, clicking the map reports the clicked point (planner adds a waypoint). */
  onMapClick?: (p: LatLng) => void;
  /** Overlay live traffic-flow tiles. */
  showTraffic?: boolean;
  /** CSS height, default 420px. */
  height?: number | string;
  className?: string;
  // ---- added by workstream B (all optional) ----
  /** Makes waypoint pins draggable; reports the new position. */
  onWaypointMove?: (waypointId: string, p: LatLng) => void;
  /** A user-supplied path (GPX import) drawn as a dashed guide line. */
  guidePath?: LatLng[];
  /** Where to center before there is anything to fit (e.g. the user's location). */
  initialCenter?: LatLng;
  /** Accessible name for the map region. */
  ariaLabel?: string;
  /** Show the legend (default true). */
  showLegend?: boolean;
}

const US_CENTER: LatLng = { lat: 39.5, lng: -98.35 };

export const CUE_GLYPH: Record<CueKind, string> = {
  accelerate: '↑',
  cruise: '→',
  coast: '≈',
  brake: '↓',
  stop: '■',
  'hill-climb': '▲',
  'hill-descent': '▼',
  traffic: '!',
  fun: '★',
  info: 'i',
};

export const CUE_NAME: Record<CueKind, string> = {
  accelerate: 'Accelerate',
  cruise: 'Cruise',
  coast: 'Coast',
  brake: 'Brake',
  stop: 'Stop',
  'hill-climb': 'Climb',
  'hill-descent': 'Descent',
  traffic: 'Traffic',
  fun: 'Fun',
  info: 'Info',
};

const SEVERITY_NAME: Record<TrafficSeverity, string> = {
  slow: 'Slow',
  queuing: 'Queuing',
  stationary: 'Stop-and-go',
  closed: 'Closed',
  roadwork: 'Roadwork',
  unknown: 'Traffic',
};

const iconCache = new Map<string, L.DivIcon>();
function divIcon(key: string, html: string, size: number): L.DivIcon {
  let icon = iconCache.get(key);
  if (!icon) {
    icon = L.divIcon({
      className: 'rm-icon',
      html,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
      popupAnchor: [0, -size / 2],
      tooltipAnchor: [size / 2, 0],
    });
    iconCache.set(key, icon);
  }
  return icon;
}

const cueIcon = (kind: CueKind, active: boolean) =>
  divIcon(
    `cue-${kind}-${active}`,
    `<span class="rm-cue rm-cue--${kind}${active ? ' is-active' : ''}" aria-hidden="true">${CUE_GLYPH[kind]}</span>`,
    active ? 34 : 26,
  );

function pinIcon(kind: Waypoint['kind'], text: string, outside: boolean): L.DivIcon {
  const safe = text.replace(/[^0-9A-Za-z▶⚑]/g, '');
  return divIcon(
    `pin-${kind}-${safe}-${outside}`,
    `<span class="rm-pin rm-pin--${kind}${outside ? ' is-outside' : ''}" aria-hidden="true"><span>${safe}</span></span>`,
    30,
  );
}

const toLL = (p: LatLng): [number, number] => [p.lat, p.lng];

export function RouteMap({
  routes = [],
  selectedRouteId,
  onSelectRoute,
  cues = [],
  activeCueId,
  onCueClick,
  waypoints = [],
  onMapClick,
  showTraffic = false,
  height = 420,
  className,
  onWaypointMove,
  guidePath,
  initialCenter,
  ariaLabel = 'Route map',
  showLegend = true,
}: RouteMapProps) {
  // On phones the open legend covers most of the map: start it closed there.
  const [legendOpen, setLegendOpen] = useState(() => typeof window === 'undefined' || !window.matchMedia?.('(max-width: 480px)').matches);
  const providers = useMapProviders();
  const dark = useIsDark();
  const [trafficOn, setTrafficOn] = useState(showTraffic);
  useEffect(() => setTrafficOn(showTraffic), [showTraffic]);
  /** Leaflet can emit a map click right after a marker drag ends; ignore those. */
  const lastDragAt = useRef(0);

  const placed = useMemo(() => waypoints.filter(isFiniteLatLng), [waypoints]);
  const selected = routes.find((r) => r.id === selectedRouteId) ?? routes[0];
  const alternatives = routes.filter((r) => r !== selected);

  const start = useMemo(() => {
    const b = boundsOf(routes, [...placed, ...(guidePath ?? [])]);
    if (b) return { bounds: L.latLngBounds([b.south, b.west], [b.north, b.east]) };
    return { center: toLL(initialCenter ?? US_CENTER), zoom: initialCenter ? 11 : 4 };
    // Only for the first render; later changes are handled by <FitView>.
  }, []);

  const severities = useMemo(() => [...new Set((selected?.traffic ?? []).map((t) => t.severity))], [selected]);
  const cueKinds = useMemo(() => [...new Set(cues.map((c) => c.kind))], [cues]);
  const simulatedTraffic = selected?.dataSource === 'simulated' && (selected?.traffic.length ?? 0) > 0;

  const style: CSSProperties = { height: typeof height === 'number' ? `${height}px` : height };
  const classes = ['rm', className, onMapClick ? 'rm--pick' : '', !providers.tomtom && dark ? 'rm--dark-osm' : '']
    .filter(Boolean)
    .join(' ');

  if (providers.status === 'loading') {
    return (
      <div className={`${classes} rm--loading`} style={style} role="status" aria-label={ariaLabel}>
        <span className="spinner" aria-hidden /> <span className="subtle">Loading map…</span>
      </div>
    );
  }

  return (
    <div className={classes} style={style}>
      <MapContainer
        className="rm-map"
        {...(start.bounds ? { bounds: start.bounds, boundsOptions: { padding: [28, 28], maxZoom: 15 } } : { center: start.center, zoom: start.zoom })}
        scrollWheelZoom
        worldCopyJump
        minZoom={2}
        aria-label={ariaLabel}
      >
        <AutoResize />
        {providers.tomtom ? (
          <TileLayer
            key={dark ? 'tt-night' : 'tt-day'}
            url={api.tileUrl(dark ? 'basemap-night' : 'basemap')}
            attribution='&copy; <a href="https://www.tomtom.com/" target="_blank" rel="noopener noreferrer">TomTom</a>'
            maxZoom={19}
          />
        ) : (
          <TileLayer
            url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors'
            maxZoom={19}
          />
        )}
        {providers.tomtom && trafficOn && (
          <TileLayer
            key={`flow-${dark}`}
            url={`${api.tileUrl('traffic-flow')}?theme=${dark ? 'dark' : 'light'}`}
            opacity={0.85}
            zIndex={5}
            maxZoom={19}
            attribution="Traffic &copy; TomTom"
          />
        )}

        <Pane name="rm-alt" style={{ zIndex: 410 }}>
          {alternatives.map((r) => (
            <AltRoute key={`${r.id}-${Boolean(onSelectRoute)}`} route={r} onSelect={onSelectRoute} />
          ))}
        </Pane>
        <Pane name="rm-guide" style={{ zIndex: 415 }}>
          {guidePath && guidePath.length > 1 && (
            <Polyline positions={thinForDisplay(guidePath).map(toLL)} {...{ className: 'rm-guide', weight: 4, dashArray: '6 8' }} interactive={false} />
          )}
        </Pane>
        <Pane name="rm-sel" style={{ zIndex: 420 }}>
          {selected && <SelectedRoute key={selected.id} route={selected} />}
        </Pane>

        {placed.map((w, i) => (
          <WaypointPin
            key={w.id}
            waypoint={w}
            index={i}
            waypoints={placed}
            onMove={onWaypointMove}
            onDragActivity={() => (lastDragAt.current = Date.now())}
          />
        ))}
        <CueMarkers cues={cues} activeCueId={activeCueId} onCueClick={onCueClick} />

        <FitView routes={routes} waypoints={placed} guidePath={guidePath} />
        {onMapClick && <ClickCatcher onMapClick={onMapClick} ignoreUntil={() => lastDragAt.current + 600} />}
      </MapContainer>

      {providers.tomtom && (
        <button
          type="button"
          className={`rm-ctl ${trafficOn ? 'is-on' : ''}`}
          aria-pressed={trafficOn}
          onClick={() => setTrafficOn((v) => !v)}
          title="Show live traffic flow on the map"
        >
          <span className="rm-ctl-dot" aria-hidden /> Live traffic
        </button>
      )}

      {showLegend && (routes.length > 0 || cues.length > 0 || Boolean(guidePath?.length)) && (
        <details className="rm-legend" open={legendOpen} onToggle={(e) => setLegendOpen(e.currentTarget.open)}>
          <summary>Legend</summary>
          <ul>
            {selected && (
              <li>
                <span className="rm-sw rm-sw--selected" aria-hidden /> Selected route
              </li>
            )}
            {alternatives.length > 0 && (
              <li>
                <span className="rm-sw rm-sw--alt" aria-hidden /> Alternative{onSelectRoute ? ' (click to pick)' : ''}
              </li>
            )}
            {guidePath && guidePath.length > 1 && (
              <li>
                <span className="rm-sw rm-sw--guide" aria-hidden /> Your imported path
              </li>
            )}
            {severities.map((s) => (
              <li key={s}>
                <span className={`rm-sw rm-sw--traffic rm-traffic--${s}`} aria-hidden /> {SEVERITY_NAME[s]}
                {simulatedTraffic ? ' (simulated)' : ''}
              </li>
            ))}
            {cueKinds.map((k) => (
              <li key={k}>
                <span className={`rm-cue rm-cue--${k} rm-cue--legend`} aria-hidden>
                  {CUE_GLYPH[k]}
                </span>{' '}
                {CUE_NAME[k]}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!providers.tomtom && simulatedTraffic && (
        <span className="rm-note badge warn" title="Add a TomTom key on the server for live traffic">
          Simulated traffic
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

// Style options (className especially) are passed as creation-time props: Leaflet only
// applies `className` when it creates the SVG path, and react-leaflet applies `pathOptions`
// after the layer is added. Components are keyed so a style change re-creates the path.
function AltRoute({ route, onSelect }: { route: RouteCandidate; onSelect?: (id: string) => void }) {
  const positions = useMemo(() => thinForDisplay(route.points).map(toLL), [route.points]);
  const handlers = useMemo(() => (onSelect ? { click: () => onSelect(route.id) } : {}), [onSelect, route.id]);
  const tip = `${route.label} · ${formatDuration(route.travelTimeS)}`;
  return (
    <>
      <Polyline positions={positions} {...{ className: 'rm-route rm-route--alt', weight: 5, lineCap: 'round' }} interactive={false} />
      <Polyline
        positions={positions}
        {...{ className: onSelect ? 'rm-hit' : 'rm-hit rm-hit--static', weight: 18, opacity: 0 }}
        interactive
        eventHandlers={handlers}
      >
        <Tooltip sticky>{onSelect ? `${tip} · click to pick` : tip}</Tooltip>
      </Polyline>
    </>
  );
}

function SelectedRoute({ route }: { route: RouteCandidate }) {
  const positions = useMemo(() => thinForDisplay(route.points).map(toLL), [route.points]);
  const traffic = useMemo(
    () => route.traffic.map((t) => ({ t, line: sliceRoute(route.points, t.startDistanceM, t.endDistanceM).map(toLL) })),
    [route],
  );
  return (
    <>
      <Polyline positions={positions} {...{ className: 'rm-route-casing', weight: 10, lineCap: 'round' }} interactive={false} />
      <Polyline positions={positions} {...{ className: 'rm-route rm-route--selected', weight: 6, lineCap: 'round' }}>
        <Tooltip sticky>
          {route.label} · {formatDuration(route.travelTimeS)}
        </Tooltip>
      </Polyline>
      {traffic.map(({ t, line }, i) =>
        line.length > 1 ? (
          <Polyline key={`${i}-${t.severity}`} positions={line} {...{ className: `rm-traffic rm-traffic--${t.severity}`, weight: 6, lineCap: 'butt' }}>
            <Tooltip sticky>
              {t.description ?? SEVERITY_NAME[t.severity]}
              {t.delaySeconds >= 30 && !t.description?.includes(' min') ? ` · +${formatDuration(t.delaySeconds)}` : ''}
              {t.averageSpeedMs ? ` · ~${formatMph(t.averageSpeedMs)}` : ''}
            </Tooltip>
          </Polyline>
        ) : null,
      )}
    </>
  );
}

function WaypointPin({
  waypoint,
  index,
  waypoints,
  onMove,
  onDragActivity,
}: {
  waypoint: Waypoint;
  index: number;
  waypoints: Waypoint[];
  onMove?: (id: string, p: LatLng) => void;
  onDragActivity?: () => void;
}) {
  const stopNumber = waypoints.slice(0, index).filter((w) => w.kind === 'stop').length + 1;
  const text = waypoint.kind === 'start' ? '▶' : waypoint.kind === 'end' ? '⚑' : String(stopNumber);
  const role = waypoint.kind === 'start' ? 'Start' : waypoint.kind === 'end' ? 'Destination' : `Stop ${stopNumber}`;
  const title = `${role}: ${waypoint.label}${onMove ? ' (drag to move)' : ''}`;
  const markerRef = useRef<L.Marker | null>(null);
  // Leaflet only reads `title` when the marker is created; keep it current.
  useEffect(() => {
    const m = markerRef.current;
    if (!m) return;
    m.options.title = title;
    m.getElement()?.setAttribute('title', title);
  }, [title]);
  const handlers = useMemo(
    () =>
      onMove
        ? {
            dragstart: () => onDragActivity?.(),
            dragend: (e: L.DragEndEvent) => {
              onDragActivity?.();
              const p = (e.target as L.Marker).getLatLng().wrap();
              onMove(waypoint.id, { lat: p.lat, lng: p.lng });
            },
          }
        : {},
    [onMove, onDragActivity, waypoint.id],
  );
  return (
    <Marker
      ref={markerRef}
      position={toLL(waypoint)}
      icon={pinIcon(waypoint.kind, text, false)}
      draggable={Boolean(onMove)}
      eventHandlers={handlers}
      title={title}
      zIndexOffset={1000}
    >
      <Tooltip direction="top" offset={[0, -12]}>
        <strong>{role}</strong>: {waypoint.label}
      </Tooltip>
    </Marker>
  );
}

function CueMarkers({ cues, activeCueId, onCueClick }: { cues: DrivingCue[]; activeCueId?: string; onCueClick?: (id: string) => void }) {
  const map = useMap();
  const refs = useRef(new Map<string, L.Marker>());
  const active = cues.find((c) => c.id === activeCueId);

  useEffect(() => {
    if (!active) return;
    const target = L.latLng(active.lat, active.lng);
    const zoom = Math.max(map.getZoom(), 13);
    if (prefersReducedMotion()) map.setView(target, zoom, { animate: false });
    else map.flyTo(target, zoom, { duration: 0.6 });
    const marker = refs.current.get(active.id);
    const t = window.setTimeout(() => marker?.openPopup(), prefersReducedMotion() ? 0 : 650);
    return () => window.clearTimeout(t);
    // Re-run only when the active cue changes.
  }, [active?.id]);

  return (
    <>
      {cues
        .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng))
        .map((c) => (
          <Marker
            key={c.id}
            position={[c.lat, c.lng]}
            icon={cueIcon(c.kind, c.id === activeCueId)}
            title={`${CUE_NAME[c.kind]}: ${c.title}`}
            zIndexOffset={c.id === activeCueId ? 900 : 500}
            ref={(m) => {
              if (m) refs.current.set(c.id, m);
              else refs.current.delete(c.id);
            }}
            eventHandlers={onCueClick ? { click: () => onCueClick(c.id) } : undefined}
          >
            <Popup>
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
        ))}
    </>
  );
}

/** Keeps Leaflet's size in sync with flex/grid layout changes. */
function AutoResize() {
  const map = useMap();
  useEffect(() => {
    const el = map.getContainer();
    const t = window.setTimeout(() => map.invalidateSize(), 0);
    if (typeof ResizeObserver === 'undefined') return () => window.clearTimeout(t);
    const ro = new ResizeObserver(() => map.invalidateSize({ pan: false }));
    ro.observe(el);
    return () => {
      window.clearTimeout(t);
      ro.disconnect();
    };
  }, [map]);
  return null;
}

/** Fits the view when the routes change; with only waypoints, moves only if one is off screen. */
function FitView({ routes, waypoints, guidePath }: { routes: RouteCandidate[]; waypoints: Waypoint[]; guidePath?: LatLng[] }) {
  const map = useMap();
  // Leaving the step mid-animation used to throw "_leaflet_pos" from Leaflet's zoom-transition handler.
  // Finish any running animation before the map is torn down (the late timer then no-ops).
  useEffect(
    () => () => {
      const m = map as L.Map & { _animatingZoom?: boolean; _onZoomTransitionEnd?: () => void };
      try {
        m.stop();
        if (m._animatingZoom) m._onZoomTransitionEnd?.();
      } catch {
        /* map already removed */
      }
    },
    [map],
  );
  const routeKey = routes.map((r) => `${r.id}:${Math.round(r.lengthM)}`).join('|');
  const wpKey = waypoints.map((w) => `${w.lat.toFixed(5)},${w.lng.toFixed(5)}`).join('|');
  const guideKey = guidePath?.length ? `${guidePath.length}:${guidePath[0].lat}` : '';
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return; // MapContainer already started at these bounds.
    }
    const animate = !prefersReducedMotion();
    if (routes.length || guidePath?.length) {
      const b = boundsOf(routes, guidePath ?? []);
      if (b) map.fitBounds(L.latLngBounds([b.south, b.west], [b.north, b.east]), { padding: [28, 28], maxZoom: 15, animate });
      return;
    }
    const b = boundsOf([], waypoints);
    if (!b) return;
    const lb = L.latLngBounds([b.south, b.west], [b.north, b.east]);
    if (map.getBounds().contains(lb)) return;
    if (waypoints.length === 1) map.setView(lb.getCenter(), Math.max(map.getZoom(), 12), { animate });
    else map.fitBounds(lb, { padding: [40, 40], maxZoom: 14, animate });
  }, [routeKey, wpKey, guideKey]);
  return null;
}

function ClickCatcher({ onMapClick, ignoreUntil }: { onMapClick: (p: LatLng) => void; ignoreUntil: () => number }) {
  useMapEvents({
    click(e) {
      // Drops on or near a marker can surface as map clicks; they are not "add a point" clicks.
      if (Date.now() < ignoreUntil()) return;
      const target = e.originalEvent?.target as Element | null;
      if (target?.closest?.('.leaflet-marker-icon, .leaflet-popup, .leaflet-control')) return;
      const p = e.latlng.wrap();
      onMapClick({ lat: p.lat, lng: p.lng });
    },
  });
  return null;
}
