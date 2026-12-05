/** Hands a route to other apps: Google Maps / Apple Maps links (approximate) and a GPX file (exact). */
import { useEffect, useMemo, useState } from 'react';
import type { ExportStopsResponseBody } from '../../shared/api';
import { GPX_MIME, gpxFileName, routeToGpx } from '../../shared/gpxExport';
import { appleMapsUrl, googleMapsUrl, mapsLinksFor } from '../../shared/mapLinks';
import type { RouteCandidate } from '../../shared/types';
import { formatMiles } from '../../shared/units';
import { checkedStopsFor } from './exportStopsApi';
import { saveRouteFile } from './saveRouteFile';
import './OpenInMaps.css';

export interface OpenInMapsProps {
  route: Pick<RouteCandidate, 'points' | 'maneuvers' | 'lengthM'>;
  name: string;
  size?: 'sm';
}

/** Result of the router check for one route object; anything else for the current route means "checking". */
type CheckState = { route: object; result: ExportStopsResponseBody | 'failed' };

type GpxState = { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; message: string } | { kind: 'error' };

export function OpenInMaps({ route, name, size }: OpenInMapsProps) {
  const baseLinks = useMemo(() => mapsLinksFor(route), [route]);
  const [gpx, setGpx] = useState<GpxState>({ kind: 'idle' });
  const [check, setCheck] = useState<CheckState | null>(null);
  const hasLinks = baseLinks !== undefined;

  useEffect(() => {
    if (!hasLinks) return;
    const ctrl = new AbortController();
    checkedStopsFor(route, ctrl.signal).then(
      (result) => setCheck({ route, result }),
      () => {
        if (!ctrl.signal.aborted) setCheck({ route, result: 'failed' });
      },
    );
    return () => ctrl.abort();
  }, [route, hasLinks]);

  if (!baseLinks) return null;
  const current = check && check.route === route ? check.result : undefined;
  const checked = current && current !== 'failed' ? current : undefined;
  const links = checked
    ? { google: googleMapsUrl(checked), apple: appleMapsUrl(checked), stops: checked.waypoints.length }
    : baseLinks;
  const cls = `btn${size === 'sm' ? ' sm' : ''}`;

  const saveGpx = async () => {
    const fileName = gpxFileName(name);
    setGpx({ kind: 'busy' });
    try {
      const outcome = await saveRouteFile(routeToGpx(route.points, { name, description: 'Planned with Throttle Coach' }), fileName, GPX_MIME, name);
      setGpx(outcome === 'downloaded' ? { kind: 'done', message: `Saved ${fileName}.` } : { kind: 'idle' });
    } catch {
      setGpx({ kind: 'error' });
    }
  };

  const stopsText = `${links.stops} ${links.stops === 1 ? 'stop' : 'stops'}`;
  let via: string;
  if (links.stops === 0) via = 'Google and Apple Maps pick their own roads';
  else if (checked?.verified) via = `Google and Apple Maps should follow this route through ${stopsText} (checked against a routing engine)`;
  else if (checked && checked.offRouteM > 0)
    via = `Google and Apple Maps follow this route through ${stopsText} but may skip about ${formatMiles(checked.offRouteM)} of it`;
  else via = `Google and Apple Maps follow this route through ${stopsText} but may take slightly different roads between them`;
  if (current === undefined) via = `Checking the stops against Maps routing… ${via}`;
  return (
    <div className="open-in-maps">
      <div className="open-in-maps-links">
        <span className="eyebrow">Open in</span>
        <a className={cls} href={links.google} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name} in Google Maps (opens in a new tab)`}>
          Google Maps
        </a>
        <a className={cls} href={links.apple} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name} in Apple Maps (opens in a new tab)`}>
          Apple Maps
        </a>
        <button type="button" className={cls} onClick={() => void saveGpx()} disabled={gpx.kind === 'busy'} aria-label={`Save ${name} as a GPX file`}>
          GPX file
        </button>
        <span className="subtle open-in-maps-status" role="status">
          {gpx.kind === 'done' ? gpx.message : gpx.kind === 'error' ? 'Could not create the GPX file.' : ''}
        </span>
      </div>
      <p className="subtle open-in-maps-note" aria-live="polite">
        {via} (Apple Maps needs iOS 18.4 or macOS 15.4). For the exact roads, open the GPX file in an app that follows a track, such as OsmAnd or
        Kurviger.
      </p>
    </div>
  );
}
