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
import 'leaflet/dist/leaflet.css';
import L from 'leaflet';
import { createContext, memo, startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { Circle, MapContainer, Marker, Pane, Polyline, Popup, Rectangle, TileLayer, Tooltip, useMap, useMapEvents } from 'react-leaflet';
import { api } from '../../api/client';
import { validControls } from '../../engine/cues/features';
import { boundsFromCorners, isValidBounds } from '../../shared/geo';
import { SCENIC_KIND_LABEL, type ScenicKind, type ScenicPoint } from '../../shared/roadTiles';
import { isLight, signalKey } from '../../shared/signals';
import { formatMph, formatDuration } from '../../shared/units';
import type {
  CueKind,
  DrivingCue,
  GeoBounds,
  LatLng,
  Maneuver,
  RouteCandidate,
  SignalSettings,
  TrafficControl,
  TrafficControlKind,
  TrafficSeverity,
  Waypoint,
} from '../../shared/types';
import { useAppStore } from '../../state/store';
import {
  isEstimatedValues,
  LightEditor,
  lightSummary,
  lightValues,
  sameEstimate,
  sameLightValues,
  type LightValues,
} from '../plan/LightEditor';
import {
  boundsOf,
  controlMarkerKey,
  isFiniteLatLng,
  nearestLineAt,
  quantizeBounds,
  sameBounds,
  selectControlsForDisplay,
  selectCuesForDisplay,
  sliceRoute,
  stableCueKeys,
  thinForDisplay,
  type Bounds,
} from './geometry';
import { prefersReducedMotion, useIsDark, useMapProviders } from './mapEnv';
import { SmoothWheelZoom } from './SmoothWheelZoom';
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
  /** Red-light settings for control popups/tooltips (defaults to app store). */
  signalSettings?: SignalSettings;
  /** Per-light override handler for control popups (defaults to app store). */
  onSignalOverride?: (key: string, redChance: number | undefined) => void;
  /** Per-light red-wait handler (seconds) for control popups (defaults to app store). */
  onSignalWaitOverride?: (key: string, waitS: number | undefined) => void;
  /**
   * A search area drawn as a non-interactive shape; fitted when no routes are shown. With a valid
   * `bounds` it is drawn as that rectangle (instead of the circle) and fitted to it.
   */
  area?: { center: LatLng; radiusM: number; bounds?: GeoBounds }; // added by D (spirited drives)
  /**
   * Draw mode: when defined, dragging on the map draws a rectangle and reports it on release
   * (drags under 12 px are ignored). Map panning and `onMapClick` are off while it is defined.
   */
  onAreaDraw?: (bounds: GeoBounds) => void;
  /** In draw mode, Escape clears any preview and calls this. */
  onAreaDrawCancel?: () => void;
  /**
   * Risky stretches of the selected route (spirited-drive safety scoring), drawn as a dashed overlay with a tooltip.
   * Same distance axis as the route's points.
   */
  hazards?: RouteHazard[]; // added by D (spirited-drive safety scoring)
  /** Scenic stops (viewpoints, waterfalls, parks, picnic spots) near the selected drive. */
  scenicStops?: ScenicPoint[]; // added by D (spirited drives V2: road tiles)
  /**
   * With `onMapClick`: a finger tap on the map asks first (a popup at the tapped point with this prompt and a confirm
   * button) and reports the point only once confirmed. Mouse and pen clicks report at once, as without it.
   */
  touchClickConfirm?: TouchClickConfirm; // added by D (spirited drives: accidental taps on phones)
}

export interface TouchClickConfirm {
  prompt: string;
  confirmLabel: string;
}

export interface RouteHazard {
  id: string;
  startDistanceM: number;
  endDistanceM: number;
  severity: 'caution' | 'danger';
  label: string;
}

const EMPTY_HAZARDS: RouteHazard[] = [];
const EMPTY_SCENIC: ScenicPoint[] = [];

const EMPTY_ROUTES: RouteCandidate[] = [];
const EMPTY_CUES: DrivingCue[] = [];
const EMPTY_WAYPOINTS: Waypoint[] = [];

/** Without a first tile load, the traffic overlay still starts after this long (basemap tiles get connections first). */
const TRAFFIC_LAYER_FALLBACK_MS = 800;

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

const CONTROL_NAME: Record<TrafficControlKind, string> = {
  signal: 'Traffic light',
  'stop-sign': 'Stop sign',
  'all-way-stop': '4-way stop',
  yield: 'Yield sign',
  'pedestrian-signal': 'Pedestrian light',
};

const iconCache = new Map<string, L.DivIcon>();
function divIcon(key: string, html: string, width: number, height = width): L.DivIcon {
  let icon = iconCache.get(key);
  if (!icon) {
    icon = L.divIcon({
      className: 'rm-icon',
      html,
      iconSize: [width, height],
      iconAnchor: [width / 2, height / 2],
      popupAnchor: [0, -height / 2],
      tooltipAnchor: [width / 2, 0],
    });
    iconCache.set(key, icon);
  }
  return icon;
}

function controlSvg(kind: TrafficControlKind, small = false): string {
  const s = small ? 14 : 20;
  switch (kind) {
    case 'signal':
      return `<svg viewBox="0 0 18 24" width="${small ? 12 : 16}" height="${small ? 16 : 22}" aria-hidden="true"><rect x="3" y="1" width="12" height="22" rx="4" class="rm-svg-housing"/><circle cx="9" cy="6" r="2.6" class="rm-svg-red"/><circle cx="9" cy="12" r="2.6" class="rm-svg-amber"/><circle cx="9" cy="18" r="2.6" class="rm-svg-green"/></svg>`;
    case 'stop-sign':
    case 'all-way-stop':
      return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true"><polygon points="7.4,1.5 16.6,1.5 22.5,7.4 22.5,16.6 16.6,22.5 7.4,22.5 1.5,16.6 1.5,7.4" class="rm-svg-stop"/><text x="12" y="14.2" text-anchor="middle" class="rm-svg-stop-text">STOP</text></svg>`;
    case 'yield':
      return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true"><polygon points="2,3 22,3 12,21" class="rm-svg-yield"/><polygon points="6.2,5.5 17.8,5.5 12,16.5" class="rm-svg-yield-inner"/></svg>`;
    case 'pedestrian-signal':
      return `<svg viewBox="0 0 22 22" width="${s}" height="${s}" aria-hidden="true"><rect x="2" y="2" width="18" height="18" rx="4" class="rm-svg-ped-bg"/><circle cx="11" cy="7" r="1.8" class="rm-svg-ped-fg"/><path d="M11 9.5v4.2m0 0-2.5 3.3M11 13.7l2.5 3.3M8 11.4h6" class="rm-svg-ped-stroke"/></svg>`;
  }
}

function controlIcon(kind: TrafficControlKind, custom: boolean): L.DivIcon {
  const customCls = custom ? ' is-custom' : '';
  const tag = kind === 'all-way-stop' ? '<span class="rm-ctrl-4way">4-way</span>' : '';
  const w = kind === 'all-way-stop' ? 30 : 22;
  const h = kind === 'all-way-stop' ? 30 : kind === 'signal' ? 24 : 22;
  return divIcon(
    `ctrl-${kind}-${custom}`,
    `<span class="rm-ctrl rm-ctrl--${kind}${customCls}" aria-hidden="true">${controlSvg(kind)}${tag}</span>`,
    w,
    h,
  );
}

const cueIcon = (kind: CueKind, active: boolean) =>
  divIcon(
    `cue-${kind}-${active}`,
    `<span class="rm-cue rm-cue--${kind}${active ? ' is-active' : ''}" aria-hidden="true">${CUE_GLYPH[kind]}</span>`,
    active ? 34 : 26,
  );

function scenicSvg(kind: ScenicKind): string {
  switch (kind) {
    case 'viewpoint':
      return '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><path d="M2 13 7 6l3.5 4.5L13 7.5 16 13Z" class="rm-svg-scenic-fill"/></svg>';
    case 'waterfall':
      return '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><path d="M9 2.5C6.5 6.5 5 8.8 5 11a4 4 0 0 0 8 0c0-2.2-1.5-4.5-4-8.5Z" class="rm-svg-scenic-fill"/></svg>';
    case 'park':
      return '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><path d="M9 2 4.5 9h2.2L4 13.5h4V16h2v-2.5h4L11.3 9h2.2Z" class="rm-svg-scenic-fill"/></svg>';
    case 'picnic':
      return '<svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true"><path d="M3 6h12v1.8h-2.5L14 13h-2l-1-3.5H7L6 13H4l1.5-5.2H3Z" class="rm-svg-scenic-fill"/></svg>';
  }
}

const scenicIcon = (kind: ScenicKind) =>
  divIcon(
    `scenic-${kind}`,
    `<span class="rm-scenic rm-scenic--${kind}" aria-hidden="true">${scenicSvg(kind)}</span>`,
    24,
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

/** The area when its center and radius are usable numbers. */
function validArea(area?: { center: LatLng; radiusM: number }): { center: LatLng; radiusM: number } | undefined {
  return area && isFiniteLatLng(area.center) && Number.isFinite(area.radiusM) && area.radiusM > 0 ? area : undefined;
}

/** Smallest drag (container px, both axes) that counts as drawing an area. */
const MIN_DRAW_PX = 12;

/** Two opposite corners of the area's bounding box (enough for boundsOf). */
function areaCorners({ center, radiusM }: { center: LatLng; radiusM: number }): LatLng[] {
  const dLat = radiusM / 111_320;
  const dLng = radiusM / (111_320 * Math.max(0.05, Math.cos((center.lat * Math.PI) / 180)));
  return [
    { lat: center.lat - dLat, lng: center.lng - dLng },
    { lat: center.lat + dLat, lng: center.lng + dLng },
  ];
}

function RouteMapImpl({
  routes = EMPTY_ROUTES,
  selectedRouteId,
  onSelectRoute,
  cues = EMPTY_CUES,
  activeCueId,
  onCueClick,
  waypoints = EMPTY_WAYPOINTS,
  onMapClick,
  showTraffic = false,
  height = 420,
  className,
  onWaypointMove,
  guidePath,
  initialCenter,
  ariaLabel = 'Route map',
  showLegend = true,
  signalSettings,
  onSignalOverride,
  onSignalWaitOverride,
  area,
  onAreaDraw,
  onAreaDrawCancel,
  hazards = EMPTY_HAZARDS,
  scenicStops = EMPTY_SCENIC,
  touchClickConfirm,
}: RouteMapProps) {
  const storeSignals = useAppStore((s) => s.signals);
  const storeSetOverride = useAppStore((s) => s.setSignalOverride);
  const storeSetWaitOverride = useAppStore((s) => s.setSignalWaitOverride);
  const signals = signalSettings ?? storeSignals;
  const setOverride = onSignalOverride ?? storeSetOverride;
  const setWaitOverride = onSignalWaitOverride ?? storeSetWaitOverride;

  // On phones the open legend covers most of the map: start it closed there.
  const [legendOpen, setLegendOpen] = useState(() => typeof window === 'undefined' || !window.matchMedia?.('(max-width: 480px)').matches);
  const providers = useMapProviders();
  const dark = useIsDark();
  const [trafficOn, setTrafficOn] = useState(showTraffic);
  useEffect(() => setTrafficOn(showTraffic), [showTraffic]);
  /** Leaflet can emit a map click right after a marker drag ends; ignore those. */
  const lastDragAt = useRef(0);
  const onDragActivity = useCallback(() => {
    lastDragAt.current = Date.now();
  }, []);
  const ignoreClicksUntil = useCallback(() => lastDragAt.current + 600, []);

  // The traffic-flow overlay waits for the basemap's first load (or a short fallback) so the basemap tiles get
  // the connections first; its default on/off state is unchanged.
  const [basemapLoaded, setBasemapLoaded] = useState(false);
  const basemapHandlers = useMemo(() => ({ load: () => setBasemapLoaded(true) }), []);
  const basemapMounted = providers.status === 'ready';
  useEffect(() => {
    if (basemapLoaded || !basemapMounted) return;
    const t = window.setTimeout(() => setBasemapLoaded(true), TRAFFIC_LAYER_FALLBACK_MS);
    return () => window.clearTimeout(t);
  }, [basemapLoaded, basemapMounted]);

  const placed = useMemo(() => waypoints.filter(isFiniteLatLng), [waypoints]);
  const selected = routes.find((r) => r.id === selectedRouteId) ?? routes[0];
  const alternatives = routes.filter((r) => r !== selected);

  const areaBounds = useMemo(
    () => (area?.bounds && isValidBounds(area.bounds) ? area.bounds : undefined),
    [area?.bounds?.south, area?.bounds?.west, area?.bounds?.north, area?.bounds?.east],
  );
  const areaCircle = useMemo(
    () => (areaBounds ? undefined : validArea(area)),
    [areaBounds, area?.center.lat, area?.center.lng, area?.radiusM],
  );
  /** Two opposite corners of whatever area shape is drawn (what the map fits to). */
  const areaFit = useMemo(
    () =>
      areaBounds
        ? [
            { lat: areaBounds.south, lng: areaBounds.west },
            { lat: areaBounds.north, lng: areaBounds.east },
          ]
        : areaCircle
          ? areaCorners(areaCircle)
          : undefined,
    [areaBounds, areaCircle],
  );

  const start = useMemo(() => {
    const b = boundsOf(routes, [...placed, ...(guidePath ?? []), ...(!routes.length && areaFit ? areaFit : [])]);
    if (b) return { bounds: L.latLngBounds([b.south, b.west], [b.north, b.east]) };
    return { center: toLL(initialCenter ?? US_CENTER), zoom: initialCenter ? 11 : 4 };
    // Only for the first render; later changes are handled by <FitView>.
  }, []);

  const severities = useMemo(() => [...new Set((selected?.traffic ?? []).map((t) => t.severity))], [selected]);
  const cueKinds = useMemo(() => [...new Set(cues.map((c) => c.kind))], [cues]);
  // The same validated list the drive plan uses: a malformed control (NaN position or distance) is never drawn.
  const selectedControls = useMemo(() => (selected ? validControls(selected) : undefined), [selected]);
  const controlKinds = useMemo(() => [...new Set((selectedControls ?? []).map((c) => c.kind))], [selectedControls]);
  // Credit Mapillary only while its data is actually shown: estimates are hidden when smart defaults are off.
  const usesMapillary =
    signals.smartDefaults !== false && Boolean(selectedControls?.some((c) => c.estimate?.sources?.includes('mapillary')));
  const simulatedTraffic = selected?.dataSource === 'simulated' && (selected?.traffic.length ?? 0) > 0;

  const reduceMotion = useMemo(() => prefersReducedMotion(), []);
  const style: CSSProperties = { height: typeof height === 'number' ? `${height}px` : height };
  const classes = ['rm', className, onMapClick && !onAreaDraw ? 'rm--pick' : '', !providers.tomtom && dark ? 'rm--dark-osm' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes} style={style}>
      <MapContainer
        className="rm-map"
        {...(start.bounds ? { bounds: start.bounds, boundsOptions: { padding: [28, 28], maxZoom: 15 } } : { center: start.center, zoom: start.zoom })}
        scrollWheelZoom={false}
        zoomSnap={0}
        zoomDelta={1}
        zoomAnimation={!reduceMotion}
        markerZoomAnimation={!reduceMotion}
        fadeAnimation={!reduceMotion}
        worldCopyJump
        minZoom={2}
        aria-label={ariaLabel}
      >
        <SmoothWheelZoom />
        <AutoResize />
        <MapillaryAttribution active={usesMapillary} />
        {/* No basemap until /api/health has answered: the map background shows, and no tiles are requested
            from a provider that is about to be replaced. */}
        {providers.status === 'ready' &&
          (providers.tomtom ? (
            <TileLayer
              key={dark ? 'tt-night' : 'tt-day'}
              url={api.tileUrl(dark ? 'basemap-night' : 'basemap')}
              attribution='&copy; <a href="https://www.tomtom.com/" target="_blank" rel="noopener noreferrer">TomTom</a>'
              maxZoom={19}
              keepBuffer={4}
              updateWhenZooming={false}
              eventHandlers={basemapHandlers}
            />
          ) : (
            <TileLayer
              key="osm"
              url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors'
              maxZoom={19}
              keepBuffer={4}
              updateWhenZooming={false}
            />
          ))}
        {providers.tomtom && trafficOn && basemapLoaded && (
          <TileLayer
            key={`flow-${dark}`}
            url={`${api.tileUrl('traffic-flow')}?theme=${dark ? 'dark' : 'light'}`}
            opacity={0.85}
            zIndex={5}
            maxZoom={19}
            keepBuffer={4}
            updateWhenZooming={false}
            attribution="Traffic &copy; TomTom"
          />
        )}

        <Pane name="rm-area" style={{ zIndex: 405 }}>
          {areaBounds ? (
            <Rectangle
              bounds={[
                [areaBounds.south, areaBounds.west],
                [areaBounds.north, areaBounds.east],
              ]}
              {...{ className: 'rm-area' }}
              interactive={false}
            />
          ) : (
            areaCircle && <Circle center={toLL(areaCircle.center)} radius={areaCircle.radiusM} {...{ className: 'rm-area' }} interactive={false} />
          )}
          {onAreaDraw && <AreaDrawer onDraw={onAreaDraw} onCancel={onAreaDrawCancel} />}
        </Pane>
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
          {selected && <SelectedRoute key={selected.id} route={selected} hazards={hazards} />}
        </Pane>

        <ViewportProvider>
          <Pane name="rm-controls" style={{ zIndex: 580 }}>
            {selected && selectedControls && selectedControls.length > 0 && (
              <ControlMarkers
                key={selected.id}
                routeId={selected.id}
                controls={selectedControls}
                maneuvers={selected.maneuvers}
                cues={cues}
                signals={signals}
                onCueClick={onCueClick}
                onSignalOverride={setOverride}
                onSignalWaitOverride={setWaitOverride}
              />
            )}
          </Pane>

          {placed.map((w) => (
            <WaypointPin
              key={w.id}
              waypoint={w}
              // Numbered from the full slot list so a pin matches its "Stop N" form row even when an earlier stop is empty.
              index={waypoints.indexOf(w)}
              waypoints={waypoints}
              onMove={onWaypointMove}
              onDragActivity={onDragActivity}
            />
          ))}
          <CueMarkers cues={cues} activeCueId={activeCueId} onCueClick={onCueClick} />
          {scenicStops.map((stop, i) => {
            if (!isFiniteLatLng(stop)) return null;
            const kindLabel = SCENIC_KIND_LABEL[stop.kind];
            const label = stop.name ? `${stop.name} (${kindLabel})` : kindLabel;
            return (
              <Marker
                key={`scenic-${stop.kind}-${stop.lat.toFixed(5)}-${stop.lng.toFixed(5)}-${i}`}
                position={[stop.lat, stop.lng]}
                icon={scenicIcon(stop.kind)}
                title={label}
                keyboard={false}
                zIndexOffset={540}
              >
                <Tooltip direction="top" offset={[0, -10]}>
                  <strong>{stop.name || kindLabel}</strong>
                  {stop.name ? ` · ${kindLabel}` : ''}
                </Tooltip>
                <Popup>
                  <div className="rm-popup">
                    <div className="rm-popup-kind">{kindLabel}</div>
                    <strong>{stop.name || kindLabel}</strong>
                    <p className="subtle">Scenic stop near this drive</p>
                  </div>
                </Popup>
              </Marker>
            );
          })}
        </ViewportProvider>

        <FitView routes={routes} waypoints={placed} guidePath={guidePath} areaCorners={areaFit} />
        {(onMapClick || onSelectRoute) && !onAreaDraw && (
          <MapTapHandler
            onMapClick={onMapClick}
            onSelectRoute={onSelectRoute}
            routes={routes}
            selectedId={selected?.id}
            ignoreUntil={ignoreClicksUntil}
            touchConfirm={onMapClick ? touchClickConfirm : undefined}
          />
        )}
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

      {showLegend && (routes.length > 0 || cues.length > 0 || scenicStops.length > 0 || Boolean(guidePath?.length) || controlKinds.length > 0) && (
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
            {hazards.some((h) => h.severity === 'danger') && (
              <li>
                <span className="rm-sw rm-sw--hazard rm-hazard--danger" aria-hidden /> Risky stretch
              </li>
            )}
            {hazards.some((h) => h.severity === 'caution') && (
              <li>
                <span className="rm-sw rm-sw--hazard rm-hazard--caution" aria-hidden /> Take care here
              </li>
            )}
            {severities.map((s) => (
              <li key={s}>
                <span className={`rm-sw rm-sw--traffic rm-traffic--${s}`} aria-hidden /> {SEVERITY_NAME[s]}
                {simulatedTraffic ? ' (simulated)' : ''}
              </li>
            ))}
            {controlKinds.map((k) => (
              <li key={k}>
                <span className={`rm-ctrl rm-ctrl--${k} rm-ctrl--legend`} aria-hidden>
                  <ControlLegendSvg kind={k} />
                </span>{' '}
                {CONTROL_NAME[k]}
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
            {scenicStops.length > 0 && (
              <li>
                <span className="rm-scenic rm-scenic--viewpoint rm-scenic--legend" aria-hidden>
                  <svg viewBox="0 0 18 18" width="12" height="12" aria-hidden>
                    <path d="M2 13 7 6l3.5 4.5L13 7.5 16 13Z" className="rm-svg-scenic-fill" />
                  </svg>
                </span>{' '}
                Scenic stop
              </li>
            )}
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

/**
 * Memoized: a parent render with unchanged props (the plan screen re-renders on unrelated store changes) must not
 * re-render the map subtree and re-bind Leaflet listeners.
 */
export const RouteMap = memo(RouteMapImpl);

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
        // Picking an alternative must not also reach the map's click handler (it would move the search center).
        bubblingMouseEvents={!onSelect}
        eventHandlers={handlers}
      >
        <Tooltip sticky>{onSelect ? `${tip} · click to pick` : tip}</Tooltip>
      </Polyline>
    </>
  );
}

function SelectedRoute({ route, hazards }: { route: RouteCandidate; hazards: RouteHazard[] }) {
  // Slices come from the thinned points too, so no overlay exceeds the display cap on a long route.
  const thin = useMemo(() => thinForDisplay(route.points), [route.points]);
  const positions = useMemo(() => thin.map(toLL), [thin]);
  const traffic = useMemo(
    () => route.traffic.map((t) => ({ t, line: sliceRoute(thin, t.startDistanceM, t.endDistanceM).map(toLL) })),
    [thin, route.traffic],
  );
  const hazardLines = useMemo(
    () => hazards.map((h) => ({ h, line: sliceRoute(thin, h.startDistanceM, h.endDistanceM).map(toLL) })),
    [thin, hazards],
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
      {hazardLines.map(({ h, line }) =>
        line.length > 1 ? (
          <Polyline key={h.id} positions={line} {...{ className: `rm-hazard rm-hazard--${h.severity}`, weight: 4, lineCap: 'butt', dashArray: '6 6' }}>
            <Tooltip sticky>{h.label}</Tooltip>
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

interface Viewport {
  zoom: number;
  bounds?: Bounds;
}

const ViewportContext = createContext<Viewport>({ zoom: 12 });

/** Tracks zoom/bounds once per map and shares them with CueMarkers and ControlMarkers. */
function ViewportProvider({ children }: { children: ReactNode }) {
  const map = useMap();
  const [view, setView] = useState<Viewport>(() => readViewport(map));
  // Bounds are quantized (see readViewport) and an unchanged zoom + bounds keeps the same state object, so a small
  // pan (or zoomend followed by moveend) triggers no re-render and no re-filtering of cues and controls.
  // Wrapped in startTransition so crossing zoom thresholds does not block the zoom-end frame.
  const update = useCallback(() => {
    startTransition(() => {
      setView((prev) => {
        const next = readViewport(map);
        return prev.zoom === next.zoom && sameBounds(prev.bounds, next.bounds) ? prev : next;
      });
    });
  }, [map]);
  const handlers = useMemo(() => ({ zoomend: update, moveend: update }), [update]);
  useMapEvents(handlers);
  return <ViewportContext.Provider value={view}>{children}</ViewportContext.Provider>;
}

/** The current zoom and (padded, grid-snapped) bounds, updated after each pan/zoom that changes them. */
function useViewport(): Viewport {
  return useContext(ViewportContext);
}

/** Leaflet reads `title` only when a marker is created; keep it current without recreating it. */
function useMarkerTitle(ref: RefObject<L.Marker | null>, title: string) {
  useEffect(() => {
    const m = ref.current;
    if (!m || m.options.title === title) return;
    m.options.title = title;
    m.getElement()?.setAttribute('title', title);
  }, [ref, title]);
}

function CueMarkers({ cues, activeCueId, onCueClick }: { cues: DrivingCue[]; activeCueId?: string; onCueClick?: (id: string) => void }) {
  const map = useMap();
  const view = useViewport();
  const refs = useRef(new Map<string, L.Marker>());
  const active = cues.find((c) => c.id === activeCueId);

  // A long route has thousands of cues; draw a thinned, viewport-aware subset (the active cue always).
  const displayed = useMemo(
    () => selectCuesForDisplay(cues, view.zoom, view.bounds, activeCueId),
    [cues, view.zoom, view.bounds, activeCueId],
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
    const target = L.latLng(active.lat, active.lng);
    const currentZoom = map.getZoom();
    const zoom = Math.max(currentZoom, 13);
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
    if (prefersReducedMotion()) {
      timers.push(window.setTimeout(open, 700));
      map.setView(target, zoom, { animate: false });
    } else {
      const size = map.getSize();
      const inView = size.x > 0 && size.y > 0 && map.getBounds().contains(target);
      if (currentZoom >= 13 && inView) {
        // Already zoomed in and visible: pan smoothly without a zoom-out/zoom-in fly arc.
        timers.push(window.setTimeout(open, 700));
        map.panTo(target, { animate: true, duration: 0.35 });
      } else {
        const zoomDiff = Math.abs(zoom - currentZoom);
        const duration = Math.min(0.95, Math.max(0.55, 0.5 + zoomDiff * 0.08));
        timers.push(window.setTimeout(open, Math.round(duration * 1000) + 300));
        map.flyTo(target, zoom, { duration });
      }
    }
    return () => {
      map.off('moveend', onEnd);
      timers.forEach((t) => window.clearTimeout(t));
    };
    // Re-run only when the active cue changes.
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
    );
  },
  (a, b) => a.active === b.active && a.onCueClick === b.onCueClick && a.register === b.register && sameCue(a.cue, b.cue),
);

/** Keeps Leaflet's size in sync with flex/grid layout changes. */
function AutoResize() {
  const map = useMap();
  useEffect(() => {
    const el = map.getContainer();
    let lastW = el.clientWidth;
    let lastH = el.clientHeight;
    const t = window.setTimeout(() => map.invalidateSize(), 0);
    if (typeof ResizeObserver === 'undefined') return () => window.clearTimeout(t);
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (Math.abs(w - lastW) < 2 && Math.abs(h - lastH) < 2) return;
      lastW = w;
      lastH = h;
      map.invalidateSize({ pan: false });
    });
    ro.observe(el);
    return () => {
      window.clearTimeout(t);
      ro.disconnect();
    };
  }, [map]);
  return null;
}

/** Quantize geographic extent to ~0.005 deg (~500 m) so re-sorting or refreshes with the same footprint do not refit. */
function quantizeExtentKey(b: Bounds | undefined): string {
  if (!b) return '';
  const q = (n: number) => Math.round(n / 0.005);
  return `${q(b.south)},${q(b.west)},${q(b.north)},${q(b.east)}`;
}

/**
 * Fits bounds smoothly: uses flyToBounds when the zoom delta exceeds Leaflet's zoomAnimationThreshold
 * (otherwise fitBounds skips animation and hard-cuts), and fitBounds for normal transitions.
 */
function fitBoundsSmooth(
  map: L.Map,
  bounds: L.LatLngBounds,
  options: { padding: [number, number]; maxZoom: number; animate: boolean },
) {
  if (options.animate) {
    const size = map.getSize();
    if (size.x > 0 && size.y > 0) {
      const currentZoom = map.getZoom();
      const targetZoom = Math.min(options.maxZoom, map.getBoundsZoom(bounds, false, L.point(options.padding)));
      const threshold = map.options.zoomAnimationThreshold ?? 4;
      if (Number.isFinite(targetZoom) && Math.abs(targetZoom - currentZoom) > threshold) {
        map.flyToBounds(bounds, { padding: options.padding, maxZoom: options.maxZoom, duration: 0.85 });
        return;
      }
    }
  }
  map.fitBounds(bounds, options);
}

/** Fits the view when the visible target extent changes; with only waypoints, moves only if one is off screen or the view is far wider than the points. */
function FitView({
  routes,
  waypoints,
  guidePath,
  areaCorners: area,
}: {
  routes: RouteCandidate[];
  waypoints: Waypoint[];
  guidePath?: LatLng[];
  /** Two opposite corners of the area to fit when there are no routes. */
  areaCorners?: LatLng[];
}) {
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
  const routeBounds = useMemo(
    () => (routes.length || guidePath?.length ? boundsOf(routes, guidePath ?? []) : undefined),
    [routes, guidePath],
  );
  const mode: 'routes' | 'area' | 'waypoints' = routes.length || guidePath?.length ? 'routes' : area ? 'area' : 'waypoints';
  const fitKey =
    mode === 'routes'
      ? `r:${quantizeExtentKey(routeBounds)}`
      : mode === 'area'
        ? `a:${area!.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join('|')}`
        : `w:${waypoints.map((w) => `${w.lat.toFixed(5)},${w.lng.toFixed(5)}`).join('|')}`;
  const prevFitKey = useRef(fitKey);
  const prevMode = useRef(mode);
  useEffect(() => {
    if (prevFitKey.current === fitKey) return; // MapContainer already started at these bounds (also StrictMode-safe).
    const wasMode = prevMode.current;
    prevFitKey.current = fitKey;
    prevMode.current = mode;
    const animate = !prefersReducedMotion();
    if (mode === 'routes') {
      if (!routeBounds) return;
      const lb = L.latLngBounds([routeBounds.south, routeBounds.west], [routeBounds.north, routeBounds.east]);
      const size = map.getSize();
      if (wasMode === 'routes' && size.x > 0 && size.y > 0) {
        const targetZoom = Math.min(15, map.getBoundsZoom(lb, false, L.point(28, 28)));
        if (map.getBounds().contains(lb) && Math.abs(targetZoom - map.getZoom()) <= 1) return;
      }
      fitBoundsSmooth(map, lb, { padding: [28, 28], maxZoom: 15, animate });
      return;
    }
    if (mode === 'area') {
      const ab = boundsOf([], area!);
      if (ab) fitBoundsSmooth(map, L.latLngBounds([ab.south, ab.west], [ab.north, ab.east]), { padding: [28, 28], maxZoom: 14, animate });
      return;
    }
    const b = boundsOf([], waypoints);
    if (!b) return;
    const lb = L.latLngBounds([b.south, b.west], [b.north, b.east]);
    // Already in view is not enough: from the US-wide view both points are "in view" yet far too small to use.
    const size = map.getSize();
    const zoom = map.getZoom();
    const closeEnough =
      waypoints.length === 1
        ? zoom >= 10
        : size.x > 0 && size.y > 0
          ? Math.min(14, map.getBoundsZoom(lb, false, L.point(40, 40))) - zoom <= 1
          : true;
    if (map.getBounds().contains(lb) && closeEnough) return;
    if (waypoints.length === 1) map.setView(lb.getCenter(), Math.max(zoom, 12), { animate });
    else fitBoundsSmooth(map, lb, { padding: [40, 40], maxZoom: 14, animate });
  }, [fitKey]);
  return null;
}

/**
 * Draw mode: drag on the map to draw a rectangle. Panning is switched off meanwhile (and restored
 * after), pointer events on the map container drive the drag, and a dashed preview follows it.
 */
function AreaDrawer({ onDraw, onCancel }: { onDraw: (b: GeoBounds) => void; onCancel?: () => void }) {
  const map = useMap();
  const [draft, setDraft] = useState<GeoBounds | null>(null);
  const onDrawRef = useRef(onDraw);
  onDrawRef.current = onDraw;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    const el = map.getContainer();
    const wasDragging = map.dragging.enabled();
    const wasBoxZoom = map.boxZoom.enabled();
    map.dragging.disable();
    map.boxZoom.disable();
    el.classList.add('rm-drawing');

    let drag: { pointerId: number; latlng: L.LatLng; px: L.Point } | null = null;
    // pointermove can fire several times per frame: keep the latest event and update React state once per frame.
    let pending: PointerEvent | null = null;
    let raf = 0;
    const cancelFrame = () => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
      pending = null;
    };
    const release = () => {
      cancelFrame();
      if (drag) {
        try {
          el.releasePointerCapture?.(drag.pointerId);
        } catch {
          /* capture already gone */
        }
      }
      drag = null;
      setDraft(null);
    };
    const corners = (e: PointerEvent) => {
      const end = map.mouseEventToLatLng(e).wrap();
      return boundsFromCorners({ lat: drag!.latlng.lat, lng: drag!.latlng.lng }, { lat: end.lat, lng: end.lng });
    };

    const down = (e: PointerEvent) => {
      // A second finger means a pinch, not a drawing.
      if (e.isPrimary === false) return release();
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      // Controls, popups and markers keep their own clicks (Leaflet stops mousedown there, not pointerdown).
      if ((e.target as Element | null)?.closest?.('.leaflet-control, .leaflet-popup, .leaflet-marker-icon')) return;
      release();
      drag = { pointerId: e.pointerId, latlng: map.mouseEventToLatLng(e).wrap(), px: map.mouseEventToContainerPoint(e) };
      try {
        el.setPointerCapture?.(e.pointerId);
      } catch {
        /* synthetic or already-ended pointer */
      }
      e.preventDefault();
    };
    const move = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      pending = e;
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        const last = pending;
        pending = null;
        if (last && drag) setDraft(corners(last));
      });
    };
    const up = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      const end = map.mouseEventToContainerPoint(e);
      const big = Math.abs(end.x - drag.px.x) >= MIN_DRAW_PX && Math.abs(end.y - drag.px.y) >= MIN_DRAW_PX;
      const bounds = big ? corners(e) : undefined;
      release();
      if (bounds && isValidBounds(bounds)) onDrawRef.current(bounds);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      release();
      onCancelRef.current?.();
    };

    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', release);
    // Capture lost without a pointerup (context menu, focus change): drop the draft instead of leaving it stuck.
    const lost = (e: PointerEvent) => {
      if (drag && e.pointerId === drag.pointerId) release();
    };
    el.addEventListener('lostpointercapture', lost);
    document.addEventListener('keydown', key);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', release);
      el.removeEventListener('lostpointercapture', lost);
      document.removeEventListener('keydown', key);
      el.classList.remove('rm-drawing');
      cancelFrame();
      drag = null;
      // The map may already be torn down on unmount.
      try {
        if (wasDragging) map.dragging.enable();
        if (wasBoxZoom) map.boxZoom.enable();
      } catch {
        /* map already removed */
      }
    };
  }, [map]);

  if (!draft || !isValidBounds(draft)) return null;
  return (
    <Rectangle
      bounds={[
        [draft.south, draft.west],
        [draft.north, draft.east],
      ]}
      {...{ className: 'rm-area-draft' }}
      interactive={false}
    />
  );
}

/** How far (screen pixels) a tap may land from a route line and still pick that route: a fingertip is not a cursor. */
const TOUCH_ROUTE_SNAP_PX = 36;
const MOUSE_ROUTE_SNAP_PX = 12;

/** Hit-testing uses the drawn (thinned) points; cached per route object, which the map keeps while it is shown. */
const hitPointsCache = new WeakMap<RouteCandidate, LatLng[]>();
const hitPoints = (r: RouteCandidate) => {
  let pts = hitPointsCache.get(r);
  if (!pts) hitPointsCache.set(r, (pts = thinForDisplay(r.points)));
  return pts;
};

/** The route whose line passes within `maxPx` of the clicked point, if any (the nearest one). */
function routeNear(map: L.Map, e: L.LeafletMouseEvent, routes: readonly RouteCandidate[], maxPx: number): string | undefined {
  const cp = e.containerPoint ?? map.latLngToContainerPoint(e.latlng);
  const a = map.containerPointToLatLng([cp.x - maxPx, cp.y - maxPx]);
  const b = map.containerPointToLatLng([cp.x + maxPx, cp.y + maxPx]);
  const near = { south: Math.min(a.lat, b.lat), north: Math.max(a.lat, b.lat), west: Math.min(a.lng, b.lng), east: Math.max(a.lng, b.lng) };
  const hit = nearestLineAt(
    cp,
    routes.map((r) => ({ key: r.id, points: hitPoints(r) })),
    maxPx,
    (q) => map.latLngToContainerPoint([q.lat, q.lng]),
    near,
  );
  return hit?.key;
}

interface MapTapHandlerProps {
  onMapClick?: (p: LatLng) => void;
  onSelectRoute?: (routeId: string) => void;
  routes: readonly RouteCandidate[];
  selectedId?: string;
  ignoreUntil: () => number;
  touchConfirm?: TouchClickConfirm;
}

/**
 * Map clicks and taps that miss every marker and route line:
 * - one that lands close to a route line picks that route (a finger easily misses the line's hit area) and never
 *   reaches `onMapClick`;
 * - otherwise it is reported through `onMapClick`; with `touchConfirm`, a finger tap first opens a confirm popup at
 *   that point, and the next tap anywhere on the map only dismisses it.
 */
function MapTapHandler(props: MapTapHandlerProps) {
  const map = useMap();
  // Latest props live in a ref so the Leaflet listeners are bound once, not on every render.
  const latest = useRef(props);
  latest.current = props;
  const [pending, setPending] = useState<LatLng>();
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const popupRef = useRef<L.Popup>(null);
  /** The input that started the current click: Leaflet's click event does not say whether it came from a finger. */
  const lastPointer = useRef('mouse');
  /** Set in `preclick`, before the open popup closes itself on that same tap. */
  const promptWasOpen = useRef(false);

  useEffect(() => {
    const el = map.getContainer();
    const onPointerDown = (e: PointerEvent) => {
      lastPointer.current = e.pointerType || 'mouse';
    };
    const onTouchStart = () => {
      lastPointer.current = 'touch';
    };
    el.addEventListener('pointerdown', onPointerDown, true);
    el.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    return () => {
      el.removeEventListener('pointerdown', onPointerDown, true);
      el.removeEventListener('touchstart', onTouchStart, true);
    };
  }, [map]);

  // A prompt belongs to the moment it was asked: drop it once confirming is off (a search started, results cleared).
  const confirmOn = Boolean(props.touchConfirm && props.onMapClick);
  useEffect(() => {
    if (!confirmOn) setPending(undefined);
  }, [confirmOn]);

  const handlers = useMemo(
    () => ({
      preclick() {
        promptWasOpen.current = pendingRef.current !== undefined;
      },
      popupclose(e: L.PopupEvent) {
        if (e.popup === popupRef.current) setPending(undefined);
      },
      click(e: L.LeafletMouseEvent) {
        const { onMapClick, onSelectRoute, routes, selectedId, ignoreUntil, touchConfirm } = latest.current;
        if (promptWasOpen.current) {
          promptWasOpen.current = false;
          setPending(undefined);
          return;
        }
        // Drops on or near a marker can surface as map clicks; they are not "add a point" clicks.
        if (Date.now() < ignoreUntil()) return;
        const target = e.originalEvent?.target as Element | null;
        // A target already gone from the page was inside something this click closed: the prompt's own Cancel or
        // confirm button (React handles it first and unmounts the popup), so `closest` can no longer see the popup.
        if (target && target.isConnected === false) return;
        if (target?.closest?.('.leaflet-marker-icon, .leaflet-popup, .leaflet-control, .rm-hit:not(.rm-hit--static)')) return;
        // Either signal is enough: iOS WebKit (Safari, and Brave/Chrome on iPhone) reports a finger tap's click as
        // pointerType "mouse", while its pointerdown/touchstart are reliable. A real mouse press resets lastPointer.
        const eventPointer = (e.originalEvent as PointerEvent | undefined)?.pointerType;
        const touch = eventPointer === 'touch' || lastPointer.current === 'touch';
        if (onSelectRoute && routes.length > 0) {
          const hit = routeNear(map, e, routes, touch ? TOUCH_ROUTE_SNAP_PX : MOUSE_ROUTE_SNAP_PX);
          if (hit) {
            if (hit !== selectedId) onSelectRoute(hit);
            return;
          }
        }
        if (!onMapClick) return;
        const w = e.latlng.wrap();
        const p = { lat: w.lat, lng: w.lng };
        if (touch && touchConfirm) setPending(p);
        else onMapClick(p);
      },
    }),
    [map],
  );
  useMapEvents(handlers);

  const confirm = () => {
    const p = pendingRef.current;
    // Cleared now, not at the next render: a quick second tap on the button must not report the point twice.
    pendingRef.current = undefined;
    setPending(undefined);
    if (p) latest.current.onMapClick?.(p);
  };

  const ask = props.touchConfirm;
  if (!pending || !ask) return null;
  return (
    <Popup
      ref={popupRef}
      position={[pending.lat, pending.lng]}
      closeButton={false}
      className="rm-confirm-popup"
      // Clear of the zoom buttons (top left) and Live traffic (top right): map controls sit above popups.
      autoPanPaddingTopLeft={[60, 60]}
      autoPanPaddingBottomRight={[16, 16]}
    >
      <div className="rm-confirm stack gap-sm">
        <p className="rm-confirm-text">{ask.prompt}</p>
        <div className="row gap-sm">
          <button type="button" className="btn primary sm" onClick={confirm}>
            {ask.confirmLabel}
          </button>
          <button type="button" className="btn sm" onClick={() => setPending(undefined)}>
            Cancel
          </button>
        </div>
      </div>
    </Popup>
  );
}

function readViewport(map: L.Map): { zoom: number; bounds?: Bounds } {
  try {
    const zoom = map.getZoom();
    const b = map.getBounds();
    const south = b.getSouth();
    const north = b.getNorth();
    const west = b.getWest();
    const east = b.getEast();
    if (!Number.isFinite(south) || !Number.isFinite(north) || north <= south || east <= west) return { zoom };
    const padLat = (north - south) * 0.2;
    const padLng = (east - west) * 0.2;
    return { zoom, bounds: quantizeBounds({ south: south - padLat, north: north + padLat, west: west - padLng, east: east + padLng }) };
  } catch {
    return { zoom: 12 };
  }
}

const MAPILLARY_MARK_SVG =
  '<svg viewBox="20 20 120 120" width="12" height="12" class="rm-mly-mark" aria-hidden="true">' +
  '<circle cx="80" cy="80" r="60" fill="#05cb63"/>' +
  '<path fill="#ffffff" d="M76.02 90.97 C74.94 90.42 74.67 89.47 75.25 88.44 C75.54 87.92 76.18 86.88 76.70 86.04 C77.42 84.88 78.46 84.88 79.05 85.22 C79.63 85.56 87.95 89.94 88.49 90.24 C89.76 90.94 91.63 89.33 90.79 87.93 C90.39 87.26 86.89 80.87 85.77 78.76 C85.27 77.80 85.40 76.94 86.53 76.36 C87.09 76.08 88.09 75.49 88.96 74.96 C89.85 74.42 91.03 74.83 91.51 75.63 C91.98 76.43 106.18 102.58 106.63 103.39 C107.53 105.00 105.78 106.73 104.13 105.83 C103.30 105.39 77.10 91.52 76.02 90.97 Z M48.35 76.35 C46.96 75.59 47.21 73.63 48.97 73.13 C50.46 72.70 62.58 68.64 66.24 67.41 C66.90 67.19 67.42 66.68 67.64 66.03 C68.89 62.37 73.06 50.14 73.52 48.77 C74.07 47.15 76.07 47.15 76.88 48.71 C77.17 49.26 88.14 69.14 88.52 69.98 C88.90 70.82 88.65 71.76 87.79 72.30 C86.92 72.83 85.51 73.64 85.02 73.94 C84.13 74.50 83.28 74.11 82.87 73.26 C82.47 72.40 79.34 66.88 78.06 64.53 C77.43 63.36 75.50 62.91 74.86 64.81 C74.39 66.18 73.30 69.37 72.74 71.03 C72.52 71.67 71.97 72.22 71.33 72.43 C69.74 72.96 66.71 73.96 64.94 74.54 C63.68 74.96 63.07 76.89 64.77 77.71 C65.12 77.88 72.79 81.99 73.58 82.36 C74.37 82.74 74.81 83.83 74.35 84.60 C73.72 85.65 72.91 86.98 72.62 87.41 C72.11 88.16 71.11 88.41 70.27 87.97 C69.43 87.52 48.85 76.62 48.35 76.35 Z"/>' +
  '</svg>';
const MAPILLARY_ATTRIBUTION_HTML =
  `Sign data &copy; <a href="https://www.mapillary.com" target="_blank" rel="noopener noreferrer" class="rm-mly-link">${MAPILLARY_MARK_SVG}Mapillary</a>`;

/** Adds/removes Mapillary attribution in Leaflet's attribution control based on the selected route. */
function MapillaryAttribution({ active }: { active: boolean }) {
  const map = useMap();
  useEffect(() => {
    const ctl = map.attributionControl;
    if (!active || !ctl) return;
    ctl.addAttribution(MAPILLARY_ATTRIBUTION_HTML);
    return () => {
      try {
        ctl.removeAttribution(MAPILLARY_ATTRIBUTION_HTML);
      } catch {
        /* map already removed */
      }
    };
  }, [map, active]);
  return null;
}

/** Lights within this distance (m) of each other that share one key are the "same" light. */
const SAME_LIGHT_M = 25;
/** Distance (m) within which a maneuver and a traffic control share an intersection (mirrors LightEditor). */
const CONTROL_MANEUVER_RADIUS_M = 90;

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

function ControlMarkers({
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
      <Marker ref={markerRef} position={position} icon={controlIcon(c.kind, custom)} title={title} pane="rm-controls" eventHandlers={handlers}>
        <Tooltip direction="top" offset={[0, -10]}>
          <strong>{label}</strong>
          {c.crossStreet ? ` · ${c.crossStreet}` : ''}
          {values ? ` · ${status}` : ''}
        </Tooltip>
        {/* Leaflet's popup pane: inheriting the marker's rm-controls pane (z 580) put cue markers (z 600) on top of it. */}
        <Popup pane="popupPane" autoPanPadding={[24, 24]} minWidth={values ? 220 : 50}>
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

function ControlLegendSvg({ kind }: { kind: TrafficControlKind }) {
  switch (kind) {
    case 'signal':
      return (
        <svg viewBox="0 0 18 24" width="11" height="15" aria-hidden>
          <rect x="3" y="1" width="12" height="22" rx="4" className="rm-svg-housing" />
          <circle cx="9" cy="6" r="2.6" className="rm-svg-red" />
          <circle cx="9" cy="12" r="2.6" className="rm-svg-amber" />
          <circle cx="9" cy="18" r="2.6" className="rm-svg-green" />
        </svg>
      );
    case 'stop-sign':
    case 'all-way-stop':
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
          <polygon points="7.4,1.5 16.6,1.5 22.5,7.4 22.5,16.6 16.6,22.5 7.4,22.5 1.5,16.6 1.5,7.4" className="rm-svg-stop" />
          {kind === 'all-way-stop' && (
            <text x="12" y="15.2" textAnchor="middle" className="rm-svg-stop-text" style={{ fontSize: '10px' }}>
              4
            </text>
          )}
        </svg>
      );
    case 'yield':
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
          <polygon points="2,3 22,3 12,21" className="rm-svg-yield" />
        </svg>
      );
    case 'pedestrian-signal':
      return (
        <svg viewBox="0 0 22 22" width="14" height="14" aria-hidden>
          <rect x="2" y="2" width="18" height="18" rx="4" className="rm-svg-ped-bg" />
          <circle cx="11" cy="7" r="2" className="rm-svg-ped-fg" />
        </svg>
      );
  }
}
