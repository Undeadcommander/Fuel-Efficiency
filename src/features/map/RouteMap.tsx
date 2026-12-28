/**
 * WORKSTREAM B owns src/features/map/**. Leaflet route map.
 *
 * RouteMapProps is a contract used by workstream C (DrivePlanView): every
 * original prop keeps its meaning; new props are optional.
 *
 * - Basemap via the /api/tiles proxy (TomTom; night style in dark mode) or
 *   OpenStreetMap tiles when the server has no TomTom key, with shaded hills on top (ReliefLayer).
 * - Optional TomTom traffic-flow overlay (toggle), hidden without a key; then
 *   the selected route line itself shows (simulated) traffic severity.
 * - Selected route thick, alternatives thin and clickable, traffic sections
 *   colored on the selected route, waypoint pins (draggable when
 *   onWaypointMove is given), cue markers with popups, active cue pan.
 */
import 'leaflet/dist/leaflet.css';
import L from 'leaflet';
import { createContext, memo, startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { Circle, CircleMarker, MapContainer, Marker, Pane, Polyline, Popup, Rectangle, TileLayer, Tooltip, useMap, useMapEvents } from 'react-leaflet';
import { api } from '../../api/client';
import { validControls } from '../../engine/cues/validControls';
import type { DistanceCursor } from '../../shared/distanceCursor';
import { isValidBounds } from '../../shared/geo';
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
  SpeedMode,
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
  roadKey,
  stableCueKeys,
  thinForDisplay,
  type Bounds,
} from './geometry';
import { prefetchDisallowed } from '../../lazyImport';
import { NARROW_QUERY } from '../drives/useIsNarrow';
import { prefersReducedMotion, reducedMotionSetting, useIsDark, useMapProviders } from './mapEnv';
import { mapPainted, markMapDrawn, markMapLeftOpening, markMapPainted, shownMap, type MapView } from './mapDrawn';
import { keptView, keptViewUsed } from './keptView';
import { ReliefLayer } from './ReliefLayer';
import { typing } from '../../shell/typing';
import { cutDissolve, dissolveTo, dissolving, guardGlide, isMapKey, onTileError, unguard } from './motion';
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
   * (drags under 12 px are ignored). Map panning and `onMapClick` are off while it is defined. Needs `AreaDrawer`.
   */
  onAreaDraw?: (bounds: GeoBounds) => void;
  /** The drawing tool (./AreaDrawer), brought by the screen that draws: the first screen's download goes without it. */
  AreaDrawer?: ComponentType<{ onDraw: (b: GeoBounds) => void; onCancel?: () => void }>;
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
  /** What to do along the selected route: draws it in the cue colors instead of one color. */
  modeBands?: ReadonlyArray<{ mode: SpeedMode; startM: number; endM: number }>;
  /** Stretches of the selected route to mark (where the picked tip applies). */
  highlight?: ReadonlyArray<{ startM: number; endM: number }>;
  /** A dot on the selected route that follows the profile chart. */
  cursor?: DistanceCursor;
  /** Width (px) covered by a panel floating over the map's right side: fitted content stays clear of it. */
  insetRight?: number;
  /** Where the zoom buttons sit; `topleft` keeps them clear of a card that folds away on the right. */
  zoomPosition?: 'bottomright' | 'topleft' | 'topright';
  /** The same for a panel over its left side. */
  insetLeft?: number;
  /** For a map that fills the screen under floating cards: how much of each side they cover (px; the right: `insetRight`). What is on the map is
      fitted between them, and again when they fold or open (unless the user has moved the map). */
  covered?: { left: number; top: number; bottom: number };
  /** Set (as a new object) when the user picks a route from a list: the map moves to that route. */
  focusRoute?: { id: string };
  /** Which screen shows the map: the app has one map that is handed on (mapHost.ts). On another screen it glides to what
      is there to see, or stays where it is if that is already in view or there is nothing. */
  screen?: string;
  /** The screen is not about the map: where its cards leave only a strip of it, the map stays as the last screen left it. */
  backdrop?: boolean;
  /** Numbered start pins for a list of routes (Go for a drive), in list order. */
  startPins?: ReadonlyArray<{ id: string; label: string; lat: number; lng: number }>;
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
/** Live traffic fades in and out over this long (RouteMap.css). */
const TRAFFIC_FADE_MS = 300;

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
function divIcon(key: string, html: string, w: number, h = w): L.DivIcon {
  // Never harder to hit than 24 px: the drawing is centered in it.
  const width = Math.max(24, w);
  const height = Math.max(24, h);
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
  AreaDrawer,
  onAreaDrawCancel,
  hazards = EMPTY_HAZARDS,
  scenicStops = EMPTY_SCENIC,
  touchClickConfirm,
  modeBands,
  highlight,
  cursor,
  insetRight = 0,
  zoomPosition = 'bottomright',
  insetLeft = 0,
  covered,
  focusRoute,
  screen,
  backdrop,
  startPins,
}: RouteMapProps) {
  const inset: Inset = { left: covered?.left ?? insetLeft, right: insetRight, top: covered?.top, bottom: covered?.bottom ?? 0 };
  const roomPoints = useRef({ autoPanPaddingTopLeft: L.point(0, 0), autoPanPaddingBottomRight: L.point(0, 0) }).current;
  Object.assign(roomPoints.autoPanPaddingTopLeft, { x: inset.left + 16, y: inset.top ?? 0 });
  Object.assign(roomPoints.autoPanPaddingBottomRight, { x: inset.right + 16, y: inset.bottom });
  const popupRoom = covered && roomPoints;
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
  const basemapHandlers = useMemo(() => {
    let drawn: unknown; // the layer that has a tile: Leaflet's `load` also comes when every tile failed
    return {
      tileload: (e: L.TileEvent) => void (drawn = e.target),
      load: (e: L.LeafletEvent) => {
        setBasemapLoaded(true);
        if (drawn === e.target) markMapPainted();
      },
      tileerror: onTileError,
    };
  }, []);
  const basemapMounted = providers.status === 'ready';
  useEffect(() => {
    if (basemapLoaded || !basemapMounted) return;
    const t = window.setTimeout(() => setBasemapLoaded(true), TRAFFIC_LAYER_FALLBACK_MS);
    return () => window.clearTimeout(t);
  }, [basemapLoaded, basemapMounted]);
  // Switched off, the traffic stays until it has faded; after that it is gone, so it loads nothing while hidden.
  useEffect(() => {
    if (basemapLoaded) markMapDrawn();
  }, [basemapLoaded]);

  const flowOn = providers.tomtom && trafficOn && basemapLoaded;
  const [flowLeft, setFlowLeft] = useState<'dark' | 'light'>();
  const flow = flowOn ? (dark ? 'dark' : 'light') : flowLeft; // what fades keeps its colors: others would be downloaded
  useEffect(() => {
    if (flowOn) return setFlowLeft(dark ? 'dark' : 'light');
    const t = window.setTimeout(() => setFlowLeft(undefined), TRAFFIC_FADE_MS + 50);
    return () => window.clearTimeout(t);
  }, [flowOn, dark]);

  const placed = useMemo(() => waypoints.filter(isFiniteLatLng), [waypoints]);
  const selected = routes.find((r) => r.id === selectedRouteId) ?? routes[0];
  const alternatives = routes.filter((r) => r !== selected);

  const areaBounds = useMemo(
    () => (area?.bounds && isValidBounds(area.bounds) ? area.bounds : undefined),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Key on the four bound numbers so identical area.bounds objects keep stable identity.
    [area?.bounds?.south, area?.bounds?.west, area?.bounds?.north, area?.bounds?.east],
  );
  const areaCircle = useMemo(
    () => (areaBounds ? undefined : validArea(area)),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Key on primitive circle fields so identical area objects keep stable identity.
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

  // Once routes are drawn the search area is only context: no tint over the map.
  const areaClass = routes.length ? 'rm-area rm-area--done' : 'rm-area';

  const start = useMemo((): { bounds?: L.LatLngBounds; center?: L.LatLng; zoom?: number; kept?: MapView } => {
    const kept = keptView();
    // (Not with another point chosen before the map was there.)
    const other = kept?.about?.startsWith('w:') && !routes.length && !guidePath?.length && !areaFit && kept.about !== pointsKey(placed);
    if (kept && !other) return { center: L.latLng(kept.lat, kept.lng), zoom: kept.zoom, kept };
    const b = boundsOf(routes, [...placed, ...(guidePath ?? []), ...(!routes.length && areaFit ? areaFit : [])]);
    if (b) return { bounds: L.latLngBounds([b.south, b.west], [b.north, b.east]) };
    return emptyView(initialCenter, inset);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Initial MapContainer view only; later changes are handled by <FitView>.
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

  const reduceMotion = useMemo(() => reducedMotionSetting(), []);
  const style: CSSProperties = { height: typeof height === 'number' ? `${height}px` : height };
  const classes = ['rm', className, onMapClick && !onAreaDraw ? 'rm--pick' : '', !providers.tomtom && dark ? 'rm--dark-osm' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes} style={style}>
      <PopupRoom.Provider value={popupRoom}>
        <MapContainer
          className="rm-map"
          {...(start.bounds ? { bounds: start.bounds, boundsOptions: { ...fitPadding(28, inset), maxZoom: 15 } } : { center: start.center, zoom: start.zoom })}
          scrollWheelZoom={false}
          zoomControl={false}
          zoomSnap={0}
          zoomDelta={1}
          zoomAnimation={!reduceMotion}
          markerZoomAnimation={!reduceMotion}
          fadeAnimation={!reduceMotion}
          worldCopyJump
          trackResize={false} // AutoResize does it: Leaflet would move the map when a phone's keyboard resizes the page
          minZoom={2}
          aria-label={ariaLabel}
        >
          <MapButtons position={zoomPosition} />
          <SmoothWheelZoom />
          <AutoResize />
          <OpeningWatch elsewhere={Boolean(start.bounds ?? start.kept ?? initialCenter)} />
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
                className="rm-osm"
                url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                attribution='&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors'
                maxZoom={19}
                keepBuffer={4}
                updateWhenZooming={false}
                eventHandlers={basemapHandlers}
              />
            ))}
          {basemapMounted && <Preload tomtom={providers.tomtom} dark={dark} />}
          {/* Like the traffic overlay, the hills wait for the basemap. */}
          {basemapMounted && basemapLoaded && <ReliefLayer dark={dark} />}
          {flow && (
            <TileLayer
              key={`flow-${flow}`}
              url={`${api.tileUrl('traffic-flow')}?theme=${flow}`}
              className="rm-flow"
              opacity={flowOn ? 0.85 : 0}
              zIndex={5}
              maxZoom={19}
              keepBuffer={4}
              updateWhenZooming={false}
              eventHandlers={flowHandlers}
              attribution="Traffic &copy; TomTom"
            />
          )}

          <Pane name="rm-area" style={{ zIndex: 405 }}>
            {areaBounds ? (
              <Rectangle
                key={areaClass}
                bounds={[
                  [areaBounds.south, areaBounds.west],
                  [areaBounds.north, areaBounds.east],
                ]}
                {...{ className: areaClass }}
                interactive={false}
              />
            ) : (
              areaCircle && <Circle key={areaClass} center={toLL(areaCircle.center)} radius={areaCircle.radiusM} {...{ className: areaClass }} interactive={false} />
            )}
            {onAreaDraw && AreaDrawer && <AreaDrawer onDraw={onAreaDraw} onCancel={onAreaDrawCancel} />}
          </Pane>
          <Pane name="rm-alt-casing" style={{ zIndex: 408 }} />
          <Pane name="rm-alt" style={{ zIndex: 410 }}>
            {/* All outlines first, so none cuts across another route's line. */}
            {alternatives.map((r) => (
              <AltCasing key={`casing-${r.id}`} route={r} />
            ))}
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
            {selected && <SelectedRoute key={roadKey(selected)} route={selected} hazards={hazards} modeBands={modeBands} highlight={highlight} />}
          </Pane>

          <ViewportProvider>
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

            {placed.map((w) => (
              <WaypointPin
                key={`${screen}-${w.id}`} // a popup reads its room once
                waypoint={w}
                // Numbered from the full slot list so a pin matches its "Stop N" form row even when an earlier stop is empty.
                index={waypoints.indexOf(w)}
                waypoints={waypoints}
                onMove={onWaypointMove}
                onDragActivity={onDragActivity}
              />
            ))}
            <CueMarkers cues={cues} activeCueId={activeCueId} onCueClick={onCueClick} minZoom={modeBands ? BANDS_CUE_ZOOM : 0} shift={covered && coveredShift(inset)} />
            {cursor && selected && <CursorDot cursor={cursor} route={selected} />}
            {startPins?.map((p, i) => (
              <StartPin key={p.id} pin={p} n={i + 1} selected={p.id === selected?.id} onSelect={onSelectRoute} />
            ))}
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
                  <Popup {...popupRoom}>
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

          <FitView startedEmpty={!start.bounds && !start.kept} startedAt={start.kept} routes={routes} waypoints={placed} guidePath={guidePath} areaCorners={areaFit} focus={focusRoute} inset={inset} initialCenter={initialCenter} screen={screen} backdrop={backdrop} hold={activeCueId !== undefined} />
          {(onMapClick || onSelectRoute) && !onAreaDraw && (
            <MapTapHandler
              key={screen}
              onMapClick={onMapClick}
              onSelectRoute={onSelectRoute}
              routes={routes}
              selectedId={selected?.id}
              ignoreUntil={ignoreClicksUntil}
              touchConfirm={onMapClick ? touchClickConfirm : undefined}
            />
          )}
        </MapContainer>
      </PopupRoom.Provider>

      {providers.tomtom && (
        <button
          type="button"
          className={`rm-ctl ${trafficOn ? 'is-on' : ''}`}
          aria-pressed={trafficOn}
          aria-label="Live traffic"
          onClick={() => setTrafficOn((v) => !v)}
          title="Show live traffic flow on the map"
        >
          <span className="rm-ctl-dot" aria-hidden />
          <span>
            <span className="rm-ctl-live">Live </span>
            <span className="rm-ctl-word">traffic</span>
          </span>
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
function AltCasing({ route }: { route: RouteCandidate }) {
  const positions = useMemo(() => thinForDisplay(route.points).map(toLL), [route.points]);
  return <Polyline positions={positions} pane="rm-alt-casing" {...{ className: 'rm-route-casing rm-route-casing--alt', weight: 9, lineCap: 'round' }} interactive={false} />;
}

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
        <Tooltip sticky className="rm-name-tip">{onSelect ? `${tip} · click to pick` : tip}</Tooltip>
      </Polyline>
    </>
  );
}

interface DistanceRange {
  startM: number;
  endM: number;
}

/** A newly picked route is drawn from start to end, then takes its colors. */
function drawIn(container: HTMLElement) {
  if (prefersReducedMotion()) return;
  for (const el of container.querySelectorAll<SVGPathElement>('.rm-route--selected, .rm-route-casing:not(.rm-route-casing--alt)')) {
    if (typeof el.animate !== 'function') return;
    el.setAttribute('pathLength', '1');
    el.animate(
      [
        { strokeDasharray: '1 2', strokeDashoffset: 1 },
        { strokeDasharray: '1 2', strokeDashoffset: 0 },
      ],
      { duration: 900, easing: 'cubic-bezier(0.65, 0, 0.35, 1)' },
    );
  }
  for (const el of container.querySelectorAll<SVGPathElement>('.rm-mode, .rm-traffic, .rm-hazard, .rm-tip')) {
    el.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 400, delay: 760, fill: 'backwards' });
  }
}

function SelectedRoute({
  route,
  hazards,
  modeBands,
  highlight,
}: {
  route: RouteCandidate;
  hazards: RouteHazard[];
  modeBands?: RouteMapProps['modeBands'];
  highlight?: readonly DistanceRange[];
}) {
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
  // One path per mode (not per stretch: a long drive changes mode thousands of times).
  const byMode = useMemo(() => {
    const out = new Map<SpeedMode, Array<Array<[number, number]>>>();
    for (const b of modeBands ?? []) {
      const line = sliceRoute(thin, b.startM, b.endM).map(toLL);
      if (line.length > 1) out.set(b.mode, [...(out.get(b.mode) ?? []), line]);
    }
    return [...out];
  }, [thin, modeBands]);
  const tipLines = useMemo(
    () => (highlight ?? []).map((h) => sliceRoute(thin, h.startM, h.endM).map(toLL)).filter((l) => l.length > 1),
    [thin, highlight],
  );
  const banded = byMode.length > 0;
  // Runs after the lines below are on the map (children's effects come first), before the browser paints them.
  const map = useMap();
  useEffect(() => drawIn(map.getContainer()), [map]);
  return (
    <>
      {tipLines.length > 0 && (
        <Polyline positions={tipLines} {...{ className: 'rm-tip', weight: 20, lineCap: 'round' }} interactive={false} />
      )}
      {/* On a banded route traffic is an edge around the line, so both can be read. */}
      {banded &&
        traffic.map(({ t, line }, i) =>
          line.length > 1 ? (
            <Polyline key={`edge-${i}-${t.severity}`} positions={line} {...{ className: `rm-traffic rm-traffic--${t.severity}`, weight: 16, lineCap: 'butt' }} interactive={false} />
          ) : null,
        )}
      <Polyline
        key={banded ? 'casing-dark' : 'casing'}
        positions={positions}
        {...{ className: `rm-route-casing${banded ? ' is-dark' : ''}`, weight: 10, lineCap: 'round' }}
        interactive={false}
      />
      <Polyline positions={positions} {...{ className: 'rm-route rm-route--selected', weight: 6, lineCap: 'round' }}>
        <Tooltip sticky className="rm-name-tip">
          {route.label} · {formatDuration(route.travelTimeS)}
        </Tooltip>
      </Polyline>
      {byMode.map(([mode, lines]) => (
        <Polyline key={`mode-${mode}`} positions={lines} {...{ className: `rm-mode rm-mode--${mode}`, weight: 6, lineCap: 'butt' }} interactive={false} />
      ))}
      {traffic.map(({ t, line }, i) =>
        line.length > 1 ? (
          <Polyline
            key={`${i}-${t.severity}-${banded}`}
            positions={line}
            {...{ className: banded ? 'rm-traffic-hit' : `rm-traffic rm-traffic--${t.severity}`, weight: banded ? 16 : 6, lineCap: 'butt' }}
          >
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

/** The dot that follows the profile chart. Subscribes on its own, so moving it re-renders nothing else on the map. */
function CursorDot({ cursor, route }: { cursor: DistanceCursor; route: RouteCandidate }) {
  const at = useSyncExternalStore(cursor.subscribe, cursor.get, () => undefined);
  if (at === undefined) return null;
  const line = sliceRoute(route.points, at, at + 1);
  const p = line[0];
  return p ? <CircleMarker center={toLL(p)} radius={9} {...{ className: 'rm-cursor' }} interactive={false} /> : null;
}

/** A numbered start point that picks its route. */
function StartPin({ pin, n, selected, onSelect }: { pin: { id: string; label: string; lat: number; lng: number }; n: number; selected: boolean; onSelect?: (id: string) => void }) {
  const handlers = useMemo(() => (onSelect ? { click: () => onSelect(pin.id) } : {}), [onSelect, pin.id]);
  return (
    <Marker
      position={[pin.lat, pin.lng]}
      icon={divIcon(`start-${n}-${selected}`, `<span class="rm-start${selected ? ' is-on' : ''}" aria-hidden="true">${n}</span>`, selected ? 38 : 32)}
      eventHandlers={handlers}
      title={`${n}. ${pin.label}`}
      zIndexOffset={selected ? 1200 : 1100}
    />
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
  const pressedMoving = useRef(false);
  const map = useMap();
  // Leaflet only reads `title` when the marker is created; keep it current.
  useEffect(() => {
    const m = markerRef.current;
    if (!m) return;
    m.options.title = title;
    m.getElement()?.setAttribute('title', title);
  }, [title]);
  // Capture press-time motion for mouse, touch, and pen alike (touch does not fire Leaflet's `mousedown`).
  useEffect(() => {
    const el = markerRef.current?.getElement();
    if (!el || !onMove) return;
    const onDown = () => {
      pressedMoving.current = (glideEnd.get(map) ?? 0) > performance.now();
    };
    el.addEventListener('pointerdown', onDown, { passive: true });
    return () => el.removeEventListener('pointerdown', onDown);
  }, [map, onMove]);
  const handlers = useMemo(
    () =>
      onMove
        ? {
            mousedown: () => {
              pressedMoving.current = (glideEnd.get(map) ?? 0) > performance.now();
            },
            dragstart: (e: L.LeafletEvent) => {
              unguard();
              cutDissolve();
              const wasMoving = pressedMoving.current || (glideEnd.get(map) ?? 0) > performance.now();
              pressedMoving.current = false;
              glideEnd.delete(map);
              (map as Movable)._stop();
              const drag = (e.target as L.Marker & { dragging?: { _draggable?: { _startPos?: L.Point; _startPoint?: L.Point } } }).dragging?._draggable;
              if (wasMoving && drag?._startPos && drag._startPoint) {
                const r = map.getContainer().getBoundingClientRect();
                drag._startPos = map.containerPointToLayerPoint(L.point(drag._startPoint.x - r.left, drag._startPoint.y - r.top));
              }
              map.fire('markerdragstart');
              onDragActivity?.();
            },
            dragend: (e: L.DragEndEvent) => {
              pinDragged.set(map, performance.now());
              onDragActivity?.();
              const p = (e.target as L.Marker).getLatLng().wrap();
              onMove(waypoint.id, { lat: p.lat, lng: p.lng });
            },
          }
        : {},
    [map, onMove, onDragActivity, waypoint.id],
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

/** On a route already colored by what to do (modeBands), cue markers only help once zoomed in on a stretch. */
const BANDS_CUE_ZOOM = 12.5;

function CueMarkers({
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

/** Keeps Leaflet's size in sync with flex/grid layout changes. */
function AutoResize() {
  const map = useMap();
  useEffect(() => {
    const el = map.getContainer();
    let lastW = el.clientWidth;
    let lastH = el.clientHeight;
    let lastLeft = el.getBoundingClientRect().left;
    const t = window.setTimeout(() => map.invalidateSize(), 0);
    if (typeof ResizeObserver === 'undefined') return () => window.clearTimeout(t);
    const fit = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (!w || !h) return; // off the page for a moment, between two screens
      if (Math.abs(w - lastW) < 2 && (Math.abs(h - lastH) < 2 || typing())) return; // a keyboard comes and goes
      lastW = w;
      lastH = h;
      map.invalidateSize({ pan: false });
      // A panel folding away moves the map's left edge: what is on the map stays where it was on the screen.
      const left = el.getBoundingClientRect().left;
      if (Math.abs(left - lastLeft) >= 1) map.panBy([left - lastLeft, 0], { animate: false, noMoveStart: true });
      lastLeft = left;
    };
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    /** The keyboard is gone: usually it is as high as before. */
    const done = () => window.setTimeout(fit, 700);
    document.addEventListener('focusout', done);
    return () => {
      window.clearTimeout(t);
      ro.disconnect();
      document.removeEventListener('focusout', done);
    };
  }, [map]);
  return null;
}

/** Reports when the map leaves the country view it opens with (`mapLeftOpening`). Before `FitView`, whose first move counts. */
function OpeningWatch({ elsewhere }: { elsewhere: boolean }) {
  const map = useMap();
  useEffect(() => {
    if (elsewhere) return markMapLeftOpening();
    map.on('movestart zoomstart', markMapLeftOpening);
    return () => void map.off('movestart zoomstart', markMapLeftOpening);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- elsewhere is the map's initial non-opening state; only checked once per map mount.
  }, [map]);
  return null;
}

/** Once the first view is there: tiles while a finger moves the map, and the soft map under the basemap (`BackingLayer.ts`; not with OpenStreetMap, whose tile policy has no room for it). */
function Preload({ tomtom, dark }: { tomtom: boolean; dark: boolean }) {
  const map = useMap();
  useEffect(() => {
    if (prefetchDisallowed()) return;
    let alive = true;
    let remove: (() => void) | undefined;
    void mapPainted
      .then(() => (alive ? import('./BackingLayer') : undefined))
      .then(
        (m) => void (alive && m && (remove = m.preload(map, tomtom ? api.tileUrl(dark ? 'basemap-night' : 'basemap') : undefined, onTileError))),
        () => undefined,
      );
    return () => {
      alive = false;
      remove?.();
    };
  }, [map, tomtom, dark]);
  return null;
}

/** Quantize geographic extent to ~0.005 deg (~500 m) so re-sorting or refreshes with the same footprint do not refit. */
function quantizeExtentKey(b: Bounds | undefined): string {
  if (!b) return '';
  const q = (n: number) => Math.round(n / 0.005);
  return `${q(b.south)},${q(b.west)},${q(b.north)},${q(b.east)}`;
}

/** To new points, area or routes: one slow glide, whatever the distance. */
function glideToBounds(map: L.Map, bounds: L.LatLngBounds, { pad, inset, maxZoom, placed }: { pad: number; inset: Inset; maxZoom: number; placed?: boolean }): void {
  const size = map.getSize();
  if (prefersReducedMotion() || size.x <= 0 || size.y <= 0) return void map.fitBounds(bounds, { ...fitPadding(pad, inset), maxZoom, animate: false });
  const to = (map as Movable)._getBoundsCenterZoom(bounds, { ...fitPadding(pad, inset), maxZoom });
  glideTo(map, to.center, to.zoom, { slow: true, placed });
}

type Movable = L.Map & {
  _animatingZoom?: boolean;
  _onZoomTransitionEnd: () => void;
  _flyToFrame?: number;
  _stop: () => Movable;
  _containerId?: number;
  _rawPanBy: (offset: L.Point) => void;
  _moveStart: (zoomChanged: boolean) => L.Map;
  _move: (center: L.LatLng, zoom: number, data?: Record<string, unknown>) => Movable;
  _moveEnd: (zoomChanged: boolean) => L.Map;
  _getBoundsCenterZoom: (bounds: L.LatLngBounds, options: L.FitBoundsOptions) => { center: L.LatLng; zoom: number };
};
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (2 - 2 * t) ** 3 / 2);
/** A little longer than the cards take to change places (TopBar.css). */
const GLIDE_MS = 900;
/** To new points, area or routes: slow enough to follow, never long enough to wait for. */
const PLACE_MS = { still: 800, perZoom: 130 };
const easeSine = (t: number) => (1 - Math.cos(Math.PI * t)) / 2;
/** When a map's glide ends, so that nothing else moves it before. */
const glideEnd = new WeakMap<L.Map, number>();
/** A pin was just dropped by hand: keep the map where the user placed it. */
const pinDragged = new WeakMap<L.Map, number>();
/** Up to this much smaller than it could be, what comes into view is only moved: panning is calmer than zooming too. */
const SAME_ZOOM = 0.75;

/**
 * Call it once a flight with a change of zoom has begun. A drag, a pinch or the wheel stops the flight wherever it is, and
 * Leaflet then leaves the roads and tiles at the size they had when it began: this draws them for where the map is.
 */
function settleIfStopped(map: L.Map): void {
  const m = map as Movable;
  const release = () => {
    delete (m as Partial<Movable>)._stop; // back to Leaflet's own
    m.off('zoomend', release);
  };
  release();
  m._stop = () => {
    release();
    m._stop();
    if (m._containerId === undefined) return m; // it is being removed
    m._move(m.getCenter(), m.getZoom());
    m.fire('zoom'); // the tiles of this zoom, not the ones it left from
    m._moveEnd(true);
    return m;
  };
  m.on('zoomend', release); // it arrived
}

const flowHandlers = { tileerror: onTileError };

/** On a phone: from this change of zoom on, or this many screens away, the map dissolves instead of moving. */
const FAR_ZOOM = 1;
const FAR_SCREENS = 1.2;

/**
 * Moves the map in one even motion, with an equally soft start and end. A change of zoom happens around the one point that
 * stays where it is, so the map never swoops out and back in as `flyTo` does.
 * `placed`: to a point the user just picked, which is worth following on a phone too.
 */
function glideTo(map: L.Map, center: L.LatLng, zoom: number, { slow = false, placed = false }: { slow?: boolean; placed?: boolean } = {}): void {
  const m = map as Movable;
  const size = m.getSize();
  if (prefersReducedMotion() || size.x <= 0 || size.y <= 0) {
    m.setView(center, zoom, { animate: false });
    return;
  }
  unguard();
  cutDissolve(); // it goes on from where that is
  m._stop();
  if (m._animatingZoom) m._onZoomTransitionEnd();
  const z0 = m.getZoom();
  const from = m.getCenter();
  const a = m.project(from, z0);
  const b = m.project(center, z0);
  const zooms = Math.abs(zoom - z0) > 0.01;
  glideEnd.delete(m);
  if (!zooms && a.distanceTo(b) < 2) return;
  const far = Math.abs(zoom - z0) >= FAR_ZOOM || a.distanceTo(b) > FAR_SCREENS * Math.max(size.x, size.y);
  const beyond = a.distanceTo(b) > 3 * Math.max(size.x, size.y) && Math.abs(zoom - z0) < 3;
  // Zooming in, around the one point that stays where it is.
  if (placed && (beyond || zoom - z0 > SAME_ZOOM)) {
    const still = b.subtract(a).divideBy(1 - 2 ** (z0 - zoom)).add(size.divideBy(2));
    const onScreen = L.bounds([0, 0], size).contains(still);
    // An address that is off the screen has no such point: there would be no tiles on the way.
    if (beyond || !onScreen || zoom - z0 >= FAR_ZOOM) return dissolveTo(m, center, zoom, beyond || !onScreen ? undefined : still);
  }
  if (!placed && far && window.matchMedia?.(NARROW_QUERY).matches) return dissolveTo(m, center, zoom);
  // Too far to follow with the eye.
  if (beyond) {
    m.flyTo(center, zoom, { duration: slow ? 1.8 : 1.4 });
    glideEnd.set(m, performance.now() + (slow ? 1800 : 1400));
    settleIfStopped(m);
    return;
  }
  const ms = slow ? PLACE_MS.still + PLACE_MS.perZoom * Math.abs(zoom - z0) : GLIDE_MS + 120 * Math.abs(zoom - z0);
  const ease = slow ? easeSine : easeInOut;
  glideEnd.set(m, performance.now() + ms);
  const full = 1 - 2 ** (z0 - zoom);
  const way = b.subtract(a);
  let begun = 0;
  let gone = L.point(0, 0);
  const frame = (now: number) => {
    begun ||= now;
    const t = Math.min(1, (now - begun) / ms);
    const k = ease(t);
    if (zooms) {
      const z = z0 + (zoom - z0) * k;
      if (t < 1) m._move(m.unproject(a.add(way.multiplyBy((1 - 2 ** (z0 - z)) / full)), z0), z, { flyTo: true });
      else m._move(center, zoom);
    } else {
      const to = way.multiplyBy(k).round();
      m._rawPanBy(to.subtract(gone));
      gone = to;
      m.fire('move');
    }
    if (t < 1) m._flyToFrame = L.Util.requestAnimFrame(frame);
    else m._moveEnd(zooms);
  };
  m._moveStart(zooms);
  // What comes into view loads now, not on arrival: no empty edges on the way. (Zooming in, all of it is in view already.)
  if (zoom - z0 < 0.01) {
    const at = m as unknown as { _zoom: number };
    at._zoom = zoom; // a layer works out what is in view from the map's zoom
    m.eachLayer((l) => {
      if (!(l instanceof L.GridLayer)) return;
      const g = l as L.GridLayer & { _update: (c: L.LatLng) => void; _setView: (c: L.LatLng, z: number, noPrune: boolean, noUpdate: boolean) => void };
      if (zooms) g._setView(center, zoom, true, false);
      else g._update(center); // `_setView` would also move the tiles there
    });
    at._zoom = z0;
    if (zooms) m._move(from, z0, { flyTo: true, pinch: true }); // back to the size and place they have now
  }
  m._flyToFrame = L.Util.requestAnimFrame(frame);
  if (zooms) settleIfStopped(m);
  if (placed) guardGlide(m, ms);
}

/** Under floating cards: how far a popup keeps from each edge of the map (it pans the map to fit). Leaflet reads a popup's
    options once, when it is made, so these two points stay the same objects and change in place. */
const PopupRoom = createContext<{ autoPanPaddingTopLeft: L.Point; autoPanPaddingBottomRight: L.Point } | undefined>(undefined);

/** What floating cards cover of the map, px. `top`: only when more than the usual room is needed there. */
interface Inset {
  left: number;
  right: number;
  top?: number;
  bottom: number;
}

/** From the middle of the open part of the map to the middle of the whole map. */
/** With nothing to fit: around `near`, else the whole country (58° wide), in the middle of what the cards leave open. */
function emptyView(near: LatLng | undefined, inset: Inset): { center: L.LatLng; zoom: number } {
  const open = typeof window === 'undefined' ? 1000 : Math.max(280, window.innerWidth - inset.left - inset.right);
  const zoom = near ? 11 : Math.min(4, Math.log2((open * 360) / (256 * 58)));
  const crs = L.CRS.EPSG3857;
  const middle = L.latLng(toLL(near ?? US_CENTER));
  return { center: inset.top === undefined ? middle : crs.pointToLatLng(crs.latLngToPoint(middle, zoom).add(coveredShift(inset)), zoom), zoom };
}

const coveredShift = (inset: Inset) => L.point((inset.right - inset.left) / 2, inset.top === undefined ? 0 : (inset.bottom - inset.top) / 2);

/**
 * How far fitted content keeps from the top: clear of the app's top bar or the map's own buttons up there, with room for
 * the pin that stands on the point. A small map (in a dialog on a phone) gives up less.
 */
const topPad = (px: number, inset: Inset) =>
  inset.top ? inset.top : inset.right || typeof window === 'undefined' || window.innerWidth > 860 ? 104 : Math.max(px, 72);

/** Room around fitted content, clear of a panel floating over a side of the map (and the bar above it). */
const fitPadding = (px: number, inset: Inset): L.FitBoundsOptions => ({
  paddingTopLeft: [px + inset.left, topPad(px, inset)],
  paddingBottomRight: [px + inset.right, px + inset.bottom],
});

/** Whether all of `lb` is on screen and, on a map under floating cards, clear of them. */
function inView(map: L.Map, lb: L.LatLngBounds, inset: Inset): boolean {
  if (!map.getBounds().contains(lb)) return false;
  if (inset.top === undefined && !inset.right) return true;
  const size = map.getSize();
  const nw = map.latLngToContainerPoint(lb.getNorthWest());
  const se = map.latLngToContainerPoint(lb.getSouthEast());
  return nw.x >= inset.left && nw.y >= (inset.top ?? 0) && se.x <= size.x - inset.right && se.y <= size.y - inset.bottom;
}

/** Drawn, not typed: where a + or − sits in its line depends on the font. */
const buttonIcon = (d: string) =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

/** Leaflet's zoom buttons with one more: back to what the map is about (`FitView` knows what that is). */
function MapButtons({ position }: { position: L.ControlPosition }) {
  const map = useMap();
  useEffect(() => {
    const zoom = L.control.zoom({ position, zoomInText: buttonIcon('M12 6v12M6 12h12'), zoomOutText: buttonIcon('M6 12h12') }).addTo(map);
    const button = L.DomUtil.create('button', 'rm-recenter', zoom.getContainer());
    button.type = 'button';
    button.title = 'Recenter the map';
    button.setAttribute('aria-label', button.title);
    button.innerHTML = buttonIcon('M20.5 3.5 3.5 10.9l7.6 2 2 7.6z');
    L.DomEvent.disableClickPropagation(button);
    L.DomEvent.on(button, 'click', () => void map.fire('recenter'));
    return () => void zoom.remove();
  }, [map, position]);
  return null;
}

const pointsKey = (points: readonly LatLng[]) => `w:${points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join('|')}`;

/** What a person uses to change something, unlike a heading or a list they scroll. */
const CONTROLS = 'button, a, input, select, textarea, label, summary, [role=button], [role=option], [role=radio], [role=tab], [role=slider], [role=switch], [role=menuitem]';

/** Fits the view when the visible target extent changes; with only waypoints, moves only if one is off screen or the view is far wider than the points. */
function FitView({
  startedEmpty,
  startedAt,
  routes,
  waypoints,
  guidePath,
  areaCorners: area,
  focus,
  inset,
  initialCenter,
  screen,
  backdrop,
  hold,
}: {
  /** The map was made with nothing to show. */
  startedEmpty: boolean;
  /** After a reload the map was made where the user had moved it. */
  startedAt?: MapView;
  routes: RouteCandidate[];
  waypoints: Waypoint[];
  guidePath?: LatLng[];
  /** Two opposite corners of the area to fit when there are no routes. */
  areaCorners?: LatLng[];
  /** The route the user just picked: fitted once per object, and again when the map changes size. */
  focus?: { id: string };
  inset: Inset;
  /** Where the map started when it had nothing to fit. */
  initialCenter?: LatLng;
  screen?: string;
  backdrop?: boolean;
  /** True while something else (the active cue) owns the view, so a resize must not refit. */
  hold: boolean;
}) {
  const map = useMap();
  // Leaving the step mid-animation used to throw "_leaflet_pos" from Leaflet's zoom-transition handler.
  // The map is removed before this component's own cleanup runs, so call the animation off as it goes (the late timer then no-ops).
  useEffect(() => {
    const m = map as L.Map & { _animatingZoom?: boolean };
    m.on('unload', () => {
      m._animatingZoom = false;
    });
  }, [map]);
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
        : pointsKey(waypoints);
  // What came while Leaflet was being set up (the user's location, usually) is still to be fitted.
  const prevFitKey = useRef(startedEmpty ? 'w:' : fitKey);
  const prevMode = useRef(startedEmpty ? 'waypoints' : mode);
  const prevCount = useRef(startedEmpty ? 0 : waypoints.length);
  // A panel or strip opening beside the map changes its size after the fit. Fit again then, unless the user has
  // moved the map since.
  const moved = useRef(Boolean(startedAt));
  /**
   * What comes back by itself after a reload (the plan, the drives, a newer location) leaves the map where the user had it.
   * `about`: what it showed then, until that is back. `acted`: the user has done something else than move the map.
   * `step`: only there; the plan changes its map while it comes back, but another step is where the user went.
   */
  const kept = useRef(startedAt && { about: startedAt.about === fitKey ? undefined : startedAt.about, acted: false, step: useAppStore.getState().step });
  const staysPut = () => {
    const k = kept.current;
    if (!k) return false;
    if (k.step !== useAppStore.getState().step) {
      kept.current = undefined;
      return false;
    }
    if (k.about === fitKey) k.about = undefined;
    else if (k.acted) {
      kept.current = undefined;
      return false;
    }
    moved.current = true;
    untouched.current = false;
    return true;
  };
  useEffect(() => {
    keptViewUsed();
    if (!kept.current) return;
    const el = map.getContainer();
    let down: [number, number] | undefined;
    const onAct = (e: Event) => {
      const at = e.target instanceof Element ? e.target : undefined;
      if (!kept.current || !at) return;
      const { clientX: x, clientY: y } = e as MouseEvent;
      if (e.type === 'pointerdown') down = [x, y];
      // In the map a click places a point or picks a road; its zoom buttons don't, nor does the click that ends a drag.
      const acted = el.contains(at)
        ? e.type === 'click' && !at.closest('.leaflet-control') && !(down && Math.hypot(x - down[0], y - down[1]) > 5)
        : e.type === 'input' || (e.type === 'keydown' ? (e as KeyboardEvent).key === 'Enter' : at.closest(CONTROLS) !== null);
      if (acted) kept.current.acted = true;
    };
    const types = ['pointerdown', 'click', 'input', 'keydown'] as const;
    for (const type of types) window.addEventListener(type, onAct, true);
    return () => types.forEach((type) => window.removeEventListener(type, onAct, true));
  }, [map]);
  const about = useRef(fitKey);
  about.current = kept.current?.about ?? fitKey;
  const refit = useRef<() => void>(() => {});
  const near = useRef(initialCenter);
  /** Nothing has been fitted yet: the map shows the country, or the surroundings of `near`. */
  const untouched = useRef(!startedAt && mode === 'waypoints' && !waypoints.length);
  /** The picked route still on screen, until the whole set changes. */
  const focused = useRef<string | undefined>(undefined);
  const focusBounds = () => {
    const r = routes.find((x) => x.id === focused.current);
    return r && boundsOf([r], []);
  };
  /** The map changed its size on the way to the points. */
  const resized = useRef(false);
  refit.current = () => {
    if (hold) return;
    if (resized.current) {
      resized.current = false;
      const b = mode === 'waypoints' && boundsOf([], waypoints);
      if (b && !inView(map, L.latLngBounds([b.south, b.west], [b.north, b.east]), inset)) return arrive.current(true);
    }
    if (moved.current) return;
    if (mode === 'waypoints') {
      // Nothing on the map yet: keep the country in the middle of the room there is.
      if (waypoints.length || inset.top === undefined || !untouched.current) return;
      const { center, zoom } = emptyView(near.current, inset);
      map.setView(center, zoom, { animate: !prefersReducedMotion() });
      return;
    }
    const b = mode === 'routes' ? (focusBounds() ?? routeBounds) : boundsOf([], area!);
    if (!b) return;
    const options = { ...fitPadding(28, inset), maxZoom: mode === 'routes' ? 15 : 14, animate: !prefersReducedMotion() };
    map.fitBounds(L.latLngBounds([b.south, b.west], [b.north, b.east]), options);
  };
  /** Refits after `ms`, or once the map has arrived where it is gliding to. */
  const refitIn = useRef((ms: number) => {
    let timer = 0;
    const wait = (left: number) => {
      timer = window.setTimeout(() => {
        const more = Math.max(dissolving() ? 100 : 0, (glideEnd.get(map) ?? 0) - performance.now());
        if (more > 0) wait(more + 50);
        else refit.current();
      }, left);
    };
    wait(ms);
    return () => window.clearTimeout(timer);
  });
  useEffect(() => {
    const mine = {
      view: () => ({ lat: map.getCenter().lat, lng: map.getCenter().lng, zoom: map.getZoom(), moved: moved.current, about: about.current }),
      show: ({ lat, lng, zoom, moved: byUser }: MapView) => {
        moved.current = byUser;
        map.setView([lat, lng], zoom, { animate: false });
      },
    };
    shownMap.current = mine;
    return () => {
      if (shownMap.current === mine) shownMap.current = undefined;
    };
  }, [map]);
  useEffect(() => {
    const el = map.getContainer();
    const onMoved = () => void (moved.current = true);
    const onStopped = () => {
      glideEnd.delete(map);
      onMoved();
    };
    let off = () => {};
    /** The user took over, or it goes somewhere else. (A click on the way does neither.) */
    const onOther = () => void (resized.current = false);
    const onResize = () => {
      off();
      if (dissolving() || (glideEnd.get(map) ?? 0) > performance.now()) resized.current = true;
      // After any running zoom animation (0.25 s), which would otherwise end on the old view.
      off = refitIn.current(300);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!isMapKey(e)) return;
      onStopped();
      onOther();
    };
    el.addEventListener('pointerdown', onMoved);
    el.addEventListener('wheel', onStopped, { passive: true });
    el.addEventListener('keydown', onKey);
    map.on('dragstart', onStopped);
    map.on('resize', onResize);
    map.on('dragstart zoomstart markerdragstart', onOther);
    return () => {
      off();
      el.removeEventListener('pointerdown', onMoved);
      el.removeEventListener('wheel', onStopped);
      el.removeEventListener('keydown', onKey);
      map.off('dragstart', onStopped);
      map.off('resize', onResize);
      map.off('dragstart zoomstart markerdragstart', onOther);
    };
  }, [map]);
  // Cards over the map folding or opening leave its size alone, but not the room between them.
  const cover = inset.top === undefined ? '' : `${inset.left},${inset.top},${inset.right},${inset.bottom}`;
  const lastCover = useRef(cover);
  const lastScreen = useRef(screen);
  const arriving = useRef(false);
  useEffect(() => {
    if (lastCover.current === cover) return;
    lastCover.current = cover;
    if (arriving.current || lastScreen.current !== screen) return; // see `arrive`
    return refitIn.current(600); // once they are in place
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Refit only on cover changes; screen is read only to defer to the screen-change effect.
  }, [cover]);
  /** Another screen shows the map now: what it has to show comes into view, unless it is already. */
  const arrive = useRef<(asked?: boolean) => void>(() => {});
  /** `asked`: with the recenter button, so to exactly there, however little that is. */
  arrive.current = (asked = false) => {
    if (backdrop && !asked) return;
    const show = (b: Bounds | undefined, pad: number, maxZoom: number) => {
      if (!b) return;
      untouched.current = false;
      moved.current = false;
      const lb = L.latLngBounds([b.south, b.west], [b.north, b.east]);
      const to = (map as Movable)._getBoundsCenterZoom(lb, { ...fitPadding(pad, inset), maxZoom });
      const spare = to.zoom - map.getZoom();
      if (!asked && spare > -0.05 && spare < SAME_ZOOM) {
        if (inView(map, lb, inset)) return;
        to.center = map.unproject(map.project(lb.getCenter(), map.getZoom()).add(coveredShift(inset)), map.getZoom());
        to.zoom = map.getZoom();
      }
      glideTo(map, to.center, to.zoom);
    };
    if (mode === 'routes') return show(focusBounds() ?? routeBounds, 28, 15);
    if (mode === 'area') return show(boundsOf([], area!), 28, 14);
    if (waypoints.length) return show(boundsOf([], waypoints), 40, waypoints.length > 1 ? 14 : 12);
    // Nothing of its own: the map stays where it is, only the country moves to the middle of the room there is.
    if (!asked && (moved.current || !untouched.current)) {
      moved.current = true;
      return;
    }
    const placed = near.current;
    near.current ??= initialCenter;
    if (asked) {
      near.current = initialCenter ?? near.current;
      moved.current = false;
      untouched.current = true;
    }
    const { center, zoom } = emptyView(near.current, inset);
    if (asked || near.current !== placed) return glideTo(map, center, zoom);
    const z = map.getZoom();
    glideTo(map, map.unproject(map.project(toLL(near.current ?? US_CENTER), z).add(coveredShift(inset)), z), z);
  };
  useEffect(() => {
    const recenter = () => {
      kept.current = undefined;
      arrive.current(true);
    };
    map.on('recenter', recenter);
    return () => void map.off('recenter', recenter);
  }, [map]);
  useEffect(() => {
    if (lastScreen.current === screen) return;
    lastScreen.current = screen;
    prevFitKey.current = fitKey;
    prevMode.current = mode;
    prevCount.current = waypoints.length;
    focused.current = undefined;
    if (staysPut()) return;
    // Once the new screen's cards have been measured.
    arriving.current = true;
    const timer = window.setTimeout(() => {
      arriving.current = false;
      arrive.current();
    }, 60);
    return () => window.clearTimeout(timer);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Run only on screen transitions; snapshots current fitKey/mode/waypoint count into refs.
  }, [screen]);
  useEffect(() => {
    if (prevFitKey.current === fitKey) return; // MapContainer already started at these bounds (also StrictMode-safe).
    const wasMode = prevMode.current;
    const sameCount = mode === 'waypoints' && wasMode === mode && waypoints.length === prevCount.current;
    const fewer = mode === 'waypoints' && waypoints.length < prevCount.current;
    const wasMoved = moved.current;
    prevCount.current = waypoints.length;
    if (mode !== 'waypoints' || waypoints.length) untouched.current = false;
    prevFitKey.current = fitKey;
    prevMode.current = mode;
    moved.current = false;
    focused.current = undefined;
    const draggedAt = pinDragged.get(map);
    pinDragged.delete(map);
    if (staysPut()) return;
    if (draggedAt !== undefined && performance.now() - draggedAt < 200 && sameCount) {
      moved.current = true;
      resized.current = false;
      return;
    }
    // Still on its way somewhere else: what is in view now says nothing.
    const gliding = (glideEnd.get(map) ?? 0) > performance.now();
    if (mode === 'routes') {
      if (!routeBounds) return;
      const lb = L.latLngBounds([routeBounds.south, routeBounds.west], [routeBounds.north, routeBounds.east]);
      const size = map.getSize();
      if (!gliding && wasMode === 'routes' && size.x > 0 && size.y > 0) {
        const targetZoom = Math.min(15, map.getBoundsZoom(lb, false, L.point(28, 28)));
        if (inView(map, lb, inset) && Math.abs(targetZoom - map.getZoom()) <= 1) return;
      }
      glideToBounds(map, lb, { pad: 28, inset, maxZoom: 15 });
      return;
    }
    if (mode === 'area') {
      const ab = boundsOf([], area!);
      if (ab) glideToBounds(map, L.latLngBounds([ab.south, ab.west], [ab.north, ab.east]), { pad: 28, inset, maxZoom: 14 });
      return;
    }
    const b = boundsOf([], waypoints);
    // One taken away, on the way there or while the user moves the map: it stops, and stays with what they see.
    if (!b || (fewer && (gliding || wasMoved || wasMode === 'routes' || dissolving()))) {
      unguard();
      cutDissolve();
      moved.current = true;
      resized.current = false;
      glideEnd.delete(map);
      (map as Movable)._stop();
      return;
    }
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
    const covered =
      inset.right > 0 &&
      waypoints.some((w) => {
        const at = map.latLngToContainerPoint(toLL(w));
        return at.x > map.getSize().x - inset.right - 16 || at.y < topPad(0, inset);
      });
    if (!gliding && inView(map, lb, inset) && closeEnough && !covered) return;
    if (waypoints.length === 1) {
      const z = gliding ? 12 : Math.max(zoom, 12);
      const by = coveredShift(inset);
      glideTo(map, by.x || by.y ? map.unproject(map.project(lb.getCenter(), z).add(by), z) : lb.getCenter(), z, { slow: true, placed: true });
    } else glideToBounds(map, lb, { pad: 40, inset, maxZoom: 14, placed: true });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- fitKey is the sole refit trigger; inset and prop identity changes must not re-glide the camera.
  }, [fitKey]);
  // After the effect above, which forgets the old pick. Later changes to the routes keep the view the user has.
  useEffect(() => {
    if (!focus) return;
    focused.current = focus.id;
    if (kept.current && !kept.current.acted) return;
    const b = focusBounds();
    if (!b) return;
    moved.current = false;
    const lb = L.latLngBounds([b.south, b.west], [b.north, b.east]);
    const to = (map as Movable)._getBoundsCenterZoom(lb, { ...fitPadding(28, inset), maxZoom: 15 });
    // Already about as big as it gets: only moved, which is easier on the eyes.
    const z = map.getZoom();
    if (inView(map, lb, inset) && Math.abs(to.zoom - z) < SAME_ZOOM) glideTo(map, map.unproject(map.project(lb.getCenter(), z).add(coveredShift(inset)), z), z);
    else glideTo(map, to.center, to.zoom);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Pan only when focus changes; later route or inset updates preserve the user's view.
  }, [focus]);
  return null;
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
  const room = useContext(PopupRoom);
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
      {...(room ?? { autoPanPaddingTopLeft: [60, 60], autoPanPaddingBottomRight: [16, 16] })}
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
