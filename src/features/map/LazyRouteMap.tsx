/**
 * RouteMap for the start screen, whose form must not wait for it: the map and Leaflet are most of that screen's
 * download. Until they arrive (or if they can't), the form beside it works as usual.
 */
import { useEffect, useId, useLayoutEffect, useState } from 'react';
import { reloadKeepingTrip } from '../../state/store';
import { useBorrowedMap } from './mapHost';
import type { RouteMapProps } from './RouteMap';

type MapComponent = typeof import('./RouteMap').RouteMap;
let loaded: MapComponent | undefined;
let pending: Promise<void> | undefined;
const load = () =>
  (pending ??= import('./RouteMap').then(
    (m) => void (loaded = m.RouteMap),
    (err: unknown) => {
      pending = undefined;
      throw err;
    },
  ));
// Together with the form, not after its first render.
void load().catch(() => undefined);

/** A screen's map: the app's one map (mapHost.ts), shown here for as long as this screen is open. */
export function ScreenMap(props: RouteMapProps) {
  const { host, place } = useBorrowedMap();
  const screen = useId();
  useLayoutEffect(() => host?.show(LazyRouteMap, { ...props, screen }));
  return host ? <div ref={place} style={{ display: 'contents' }} /> : <LazyRouteMap {...props} />;
}

export function LazyRouteMap(props: RouteMapProps) {
  // Not <Suspense>: React holds its fallback for 300 ms, even when the map is there at once.
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>(loaded ? 'ready' : 'loading');
  useEffect(() => {
    if (loaded) return setState('ready');
    let alive = true;
    load().then(
      () => alive && setState('ready'),
      () => alive && setState('failed'),
    );
    return () => {
      alive = false;
    };
  }, [props.screen]); // another screen tries again
  const Map = loaded;
  if (Map) return <Map {...props} />;
  return (
    <div className="start-map-wait" aria-busy={state === 'loading'}>
      {state === 'failed' && (
        <p role="alert">
          The map couldn&apos;t load. You can still type your trip.{' '}
          <button type="button" className="text-link" onClick={() => void reloadKeepingTrip({ force: true })}>
            Reload the page
          </button>
        </p>
      )}
    </div>
  );
}
