/** Hands a route to other apps: Google Maps / Apple Maps links (checked), "Directions to start", QR code, and GPX (exact). */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ExportStopsResponseBody } from '../../shared/api';
import { GPX_MIME, gpxFileName, routeToGpx } from '../../shared/gpxExport';
import { appleMapsUrl, googleMapsUrl, mapsLinksFor, startLinksFor } from '../../shared/mapLinks';
import { formatMiles } from '../../shared/units';
import {
  checkedStopsFor,
  peekCheckedStops,
  promoteCheckedStops,
  routeExportKey,
  type ExportableRoute,
} from './exportStopsApi';
import { useDismiss } from '../../shell/useDismiss';
import { PhoneQrPanel } from './PhoneQrPanel';
import { saveRouteFile } from './saveRouteFile';
import './OpenInMaps.css';

export interface OpenInMapsProps {
  route: ExportableRoute;
  name: string;
  size?: 'sm';
  /**
   * Check the stops with the server as soon as this mounts (default true). Pass false on unselected cards so
   * checks wait for selection, hover/focus, or opening "Send to phone".
   */
  autoCheck?: boolean;
  /**
   * 'row' (default): every choice side by side. 'menu': "Send to phone" and an "Open in Maps" button that opens the
   * rest. 'bar': for a phone, "Open in Maps" and "GPX file" across the whole width.
   */
  layout?: 'row' | 'menu' | 'bar';
  /** More buttons at the end of the row ('menu' only). */
  children?: ReactNode;
}

/** Result of the router check for one route geometry key. */
type CheckState = { key: string; result: ExportStopsResponseBody | 'failed' };

type GpxState = { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; message: string } | { kind: 'error' };

/** Debounce hover on map links so sweeping the cursor down a list of cards does not queue checks. */
const HOVER_CHECK_DELAY_MS = 250;

/** The menu may open below the card's visible part (a phone's half raised sheet). At module level, so it runs once per opening. */
const intoView = (el: HTMLElement | null) => el?.scrollIntoView?.({ block: 'nearest' });

export function OpenInMaps({ route, name, size, autoCheck = true, layout = 'row', children }: OpenInMapsProps) {
  const baseLinks = useMemo(() => mapsLinksFor(route), [route]);
  const startLinks = useMemo(() => startLinksFor(route), [route]);
  const hasLinks = baseLinks !== undefined;
  const routeKey = useMemo(() => (hasLinks ? routeExportKey(route) : ''), [route, hasLinks]);

  const [gpx, setGpx] = useState<GpxState>({ kind: 'idle' });
  // The "Saved route-a.gpx." status belongs to the route/name it was saved for.
  const gpxKey = `${routeKey}|${name}`;
  const gpxKeyRef = useRef(gpxKey);
  gpxKeyRef.current = gpxKey;
  useEffect(() => {
    setGpx({ kind: 'idle' });
  }, [gpxKey]);
  const [check, setCheck] = useState<CheckState | null>(null);
  const [requestedKey, setRequestedKey] = useState<string>('');
  const [startOpen, setStartOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useDismiss(menuOpen, closeMenu, menuRef, menuBtnRef);
  const startBtnRef = useRef<HTMLButtonElement>(null);
  const startPanelId = useId();
  const routeRef = useRef(route);
  routeRef.current = route;
  const priorityRef = useRef<'high' | 'normal'>(autoCheck ? 'high' : 'normal');
  if (autoCheck) priorityRef.current = 'high';
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // oxlint-disable-next-line react-hooks/exhaustive-deps -- check invalidates the memo after checkedStopsFor populates the module cache.
  const cached = useMemo(() => (hasLinks ? peekCheckedStops(route) : undefined), [route, hasLinks, check]);
  const shouldCheck = hasLinks && !cached && (autoCheck || requestedKey === routeKey);

  // Key on `routeKey` (geometry fingerprint), not `route` object identity, so traffic auto-refreshes or
  // parent re-renders with identical geometry do not abort and restart an in-flight check.
  useEffect(() => {
    if (!shouldCheck) return;
    const ctrl = new AbortController();
    checkedStopsFor(routeRef.current, ctrl.signal, { priority: priorityRef.current }).then(
      (result) => setCheck({ key: routeKey, result }),
      () => {
        if (!ctrl.signal.aborted) setCheck({ key: routeKey, result: 'failed' });
      },
    );
    return () => ctrl.abort();
  }, [routeKey, shouldCheck]);

  useEffect(() => {
    if (hasLinks && autoCheck) promoteCheckedStops(routeRef.current);
  }, [routeKey, hasLinks, autoCheck]);

  useEffect(
    () => () => {
      if (hoverTimerRef.current !== undefined) clearTimeout(hoverTimerRef.current);
    },
    [],
  );

  const cancelHoverCheck = () => {
    if (hoverTimerRef.current !== undefined) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
  };

  const requestCheck = (priority: 'high' | 'normal' = 'high') => {
    cancelHoverCheck();
    if (!hasLinks || cached) return;
    if (priority === 'high') {
      priorityRef.current = 'high';
      promoteCheckedStops(routeRef.current);
    }
    if (requestedKey !== routeKey) setRequestedKey(routeKey);
  };

  const scheduleHoverCheck = () => {
    if (!hasLinks || cached || shouldCheck || hoverTimerRef.current !== undefined) return;
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = undefined;
      requestCheck('normal');
    }, HOVER_CHECK_DELAY_MS);
  };

  if (!baseLinks) return null;
  const current = cached ?? (check && check.key === routeKey ? check.result : undefined);
  const checked = current && current !== 'failed' ? current : undefined;
  const isChecking = shouldCheck && current === undefined;
  const links = checked
    ? { google: googleMapsUrl(checked), apple: appleMapsUrl(checked), stops: checked.waypoints.length }
    : baseLinks;
  const cls = `btn${size === 'sm' ? ' sm' : ''}`;

  const saveGpx = async () => {
    const fileName = gpxFileName(name);
    const savedFor = gpxKey;
    setGpx({ kind: 'busy' });
    try {
      const outcome = await saveRouteFile(routeToGpx(route.points, { name, description: 'Planned with Throttle Coach' }), fileName, GPX_MIME, name);
      if (gpxKeyRef.current !== savedFor) return; // another route was picked while saving
      setGpx(outcome === 'downloaded' ? { kind: 'done', message: `Saved ${fileName}.` } : { kind: 'idle' });
    } catch {
      if (gpxKeyRef.current === savedFor) setGpx({ kind: 'error' });
    }
  };

  const closeStart = () => {
    setStartOpen(false);
    startBtnRef.current?.focus();
  };

  const stopsText = `${links.stops} ${links.stops === 1 ? 'stop' : 'stops'}`;
  let via: string;
  if (links.stops === 0) via = 'Google and Apple Maps pick their own roads';
  else if (checked?.verified) via = `Google and Apple Maps should follow this route through ${stopsText} (checked against a routing engine)`;
  else if (checked && checked.offRouteM > 0)
    via = `Google and Apple Maps follow this route through ${stopsText} but may skip about ${formatMiles(checked.offRouteM)} of it`;
  else via = `Google and Apple Maps follow this route through ${stopsText} but may take slightly different roads between them`;
  if (isChecking) via = `Checking the stops against Maps routing… ${via}`;

  const mapsLinks = (
    <>
      <a
        className={cls}
        href={links.google}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open ${name} in Google Maps (opens in a new tab)`}
        onMouseEnter={scheduleHoverCheck}
        onMouseLeave={cancelHoverCheck}
        onFocus={() => requestCheck('high')}
        onClick={() => requestCheck('high')}
      >
        Google Maps
      </a>
      <a
        className={cls}
        href={links.apple}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open ${name} in Apple Maps (opens in a new tab)`}
        onMouseEnter={scheduleHoverCheck}
        onMouseLeave={cancelHoverCheck}
        onFocus={() => requestCheck('high')}
        onClick={() => requestCheck('high')}
      >
        Apple Maps
      </a>
    </>
  );
  const gpxButton = (
    <button type="button" className={cls} onClick={() => void saveGpx()} disabled={gpx.kind === 'busy'} aria-label={`Save ${name} as a GPX file`}>
      GPX file
    </button>
  );
  const status = (
    <span className="subtle open-in-maps-status" role="status">
      {gpx.kind === 'done' ? gpx.message : gpx.kind === 'error' ? 'Could not create the GPX file.' : ''}
    </span>
  );
  const startButton = startLinks && (
    <button
      type="button"
      ref={startBtnRef}
      className={cls}
      aria-expanded={startOpen}
      aria-controls={startPanelId}
      onClick={() => setStartOpen((o) => !o)}
    >
      Directions to start
    </button>
  );
  const startPanel = startOpen && startLinks && (
  <div
    id={startPanelId}
    role="group"
    aria-label={`Directions to the start of ${name}`}
    className="open-in-maps-start panel"
  >
    <span className="eyebrow">Get to start</span>
    <a
      className="btn sm"
      href={startLinks.google}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Directions to start of ${name} in Google Maps (opens in a new tab)`}
    >
      Google Maps
    </a>
    <a
      className="btn sm"
      href={startLinks.apple}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Directions to start of ${name} in Apple Maps (opens in a new tab)`}
    >
      Apple Maps
    </a>
    <a
      className="btn sm"
      href={startLinks.waze}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Directions to start of ${name} in Waze (opens in a new tab)`}
    >
      Waze
    </a>
    <button type="button" className="btn sm open-in-maps-start-close" aria-label="Close directions to start" onClick={closeStart}>
      Close
    </button>
  </div>
);
  const note = (
    <p className="subtle open-in-maps-note" aria-live="polite">
      {via} (Apple Maps needs iOS 18.4 or macOS 15.4). For the exact roads, open the GPX file in an app that follows a track, such as OsmAnd or
      Kurviger.
    </p>
  );
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (startOpen && e.key === 'Escape') {
      e.stopPropagation();
      closeStart();
    }
  };

  if (layout === 'row')
    return (
      <div className="open-in-maps" onKeyDown={onKeyDown}>
        <div className="open-in-maps-links">
          <span className="eyebrow">Open in</span>
          {mapsLinks}
          {gpxButton}
          <PhoneQrPanel googleUrl={links.google} appleUrl={links.apple} routeName={name} statusNote={via} size={size} onOpen={() => requestCheck('high')} />
          {startButton}
          {status}
        </div>
        {startPanel}
        {note}
      </div>
    );

  return (
    <div className={`open-in-maps is-${layout}`} onKeyDown={onKeyDown}>
      <div className="open-in-maps-links">
        {layout === 'menu' && (
          <PhoneQrPanel primary googleUrl={links.google} appleUrl={links.apple} routeName={name} statusNote={via} onOpen={() => requestCheck('high')} />
        )}
        <div className="open-in-maps-more" ref={menuRef}>
          <button
            type="button"
            ref={menuBtnRef}
            className={`btn ${layout === 'bar' ? 'primary' : ''}`}
            aria-expanded={menuOpen}
            aria-controls={menuId}
            onClick={() => {
              if (!menuOpen) requestCheck('high');
              setMenuOpen((o) => !o);
            }}
          >
            Open in Maps
          </button>
          {menuOpen && (
            <div id={menuId} ref={intoView} role="group" aria-label={`Open ${name} in another app`} className="open-in-maps-menu">
              <div className="open-in-maps-links">
                {mapsLinks}
                {layout === 'menu' && gpxButton}
                {startButton}
              </div>
              {startPanel}
              {note}
            </div>
          )}
        </div>
        {layout === 'bar' && gpxButton}
        {children}
      </div>
      {status}
    </div>
  );
}
