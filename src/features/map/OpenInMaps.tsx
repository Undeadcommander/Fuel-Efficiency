/** Hands a route to other apps: Google Maps / Apple Maps links (approximate) and a GPX file (exact). */
import { useMemo, useState } from 'react';
import { GPX_MIME, gpxFileName, routeToGpx } from '../../shared/gpxExport';
import { mapsLinksFor } from '../../shared/mapLinks';
import type { RouteCandidate } from '../../shared/types';
import { saveRouteFile } from './saveRouteFile';
import './OpenInMaps.css';

export interface OpenInMapsProps {
  route: Pick<RouteCandidate, 'points' | 'maneuvers' | 'lengthM'>;
  name: string;
  size?: 'sm';
}

type GpxState = { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; message: string } | { kind: 'error' };

export function OpenInMaps({ route, name, size }: OpenInMapsProps) {
  const links = useMemo(() => mapsLinksFor(route), [route]);
  const [gpx, setGpx] = useState<GpxState>({ kind: 'idle' });
  if (!links) return null;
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

  const via =
    links.stops === 0
      ? 'Google and Apple Maps pick their own roads'
      : `Google and Apple Maps follow this route through ${links.stops} ${links.stops === 1 ? 'stop' : 'stops'} but may take slightly different roads between them`;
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
      <p className="subtle open-in-maps-note">
        {via} (Apple Maps needs iOS 18.4 or macOS 15.4). For the exact roads, open the GPX file in an app that follows a track, such as OsmAnd or
        Kurviger.
      </p>
    </div>
  );
}
