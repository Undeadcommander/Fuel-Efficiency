/**
 * The start screen: a map with one card over it that asks for the car, the
 * trip and the driving style.
 *  (a) location gate + "Unsupported area" banner outside the US,
 *  (b) start / stops / destination with US-only typeahead, locate, reorder,
 *      remove and a per-point "outside the US" error,
 *  (c) click the map to fill the next empty point (or add a via stop),
 *  (d) GPX import ("follow my exact route"),
 *  (e) leave now vs depart at (predicted traffic),
 *  (f) avoid highways / tolls,
 *  (g) "Plan my drive" with loading/error, traffic source and warnings.
 */
import { Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CarPane, GpxImport, loadCarPane } from '../../lazyScreens';
import { haversineM } from '../../shared/geo';
import type { LatLng } from '../../shared/types';
import { AppFooter } from '../../shell/AppFooter';
import { ChevronDown } from '../../shell/icons';
import { useBackCloses } from '../../shell/backCloses';
import { EdgeTab } from '../../shell/MapToggle';
import { goTo } from '../../shell/goTo';
import { canMorph, morph, morphSoon } from '../../shell/morph';
import { ScrollThumb } from '../../shell/ScrollThumb';
import { SheetCard, useSheet, type SheetPlace } from '../../shell/Sheet';
import { StyleControl } from '../../shell/StyleControl';
import { takeRestoredStart, useAppStore } from '../../state/store';
import { useIsNarrow } from '../../shell/useIsNarrow';
import { ScreenMap } from '../map/LazyRouteMap';
import { unasked } from '../map/mapDrawn';
import { current, dragSlotPoint, LeavingField, placePoint, setSlotPoint, TripOptions, TripPoints, TripUndoNote, useTripForm } from './TripFields';
import { useLocationGate } from './useLocationGate';
import { isFilled, MAX_WAYPOINT_SLOTS } from './waypoints';
import './RoutePlanner.css';

/** Width the card takes from the map's right side on a desktop: its 520px plus the gap beside it. */
const CARD_INSET = 556;
/** Farther than one Wi-Fi fix strays from the next. */
const MOVED_M = 500;

export function RoutePlanner() {
  const form = useTripForm();
  const { slots, filled, locked, atPointLimit, loading, blocker, routes, stale, gpx, vehicle, onImport, onRemoveGpx } = form;
  const fixedPath = useAppStore((s) => s.fixedPath);
  const prefs = useAppStore((s) => s.style.preferences);
  const cancelPlanning = useAppStore((s) => s.cancelPlanning);
  const { location, locate } = useLocationGate({
    onAutoLocated: (p) => {
      const start = current()[0];
      const s = useAppStore.getState();
      if (s.location.status === 'outside-us' || s.fixedPath) return;
      // Put back after a reload, "Current location" may be where the user was hours ago.
      const moved = takeRestoredStart(start.id) && start.label.startsWith('Current location') && haversineM(start, p) > MOVED_M;
      if (!isFilled(start) || moved) unasked(() => setSlotPoint(start.id, p, 'Current location'));
    },
  });
  const hasPlan = routes.status === 'ready' && Boolean(routes.response) && !stale;
  // A plan that just arrived is about to replace this screen: the card keeps its "working" look until it is gone.
  // (Told apart by the request it answers, so undoing an edit doesn't make an old plan look new.)
  const fetchedFor = useAppStore((s) => s.routes.fetchedFor);
  const arrived = hasPlan ? fetchedFor : undefined;
  const [settled, setSettled] = useState(arrived);
  useEffect(() => {
    if (!arrived) return;
    const t = window.setTimeout(() => setSettled(arrived), 500);
    return () => window.clearTimeout(t);
  }, [arrived]);
  const busy = loading || (arrived !== undefined && arrived !== settled);
  const narrow = useIsNarrow();
  const [moreOpen, setMoreOpen] = useState(false);
  /** Folded away for more map (on a phone the card is a sheet instead). */
  const [cardOpen, setCardOpen] = useState(true);
  const cardRef = useRef<HTMLDivElement>(null);
  const sheet = useSheet(cardRef, narrow);
  /** The card shows the car chooser; the trip form waits behind it as it was left. */
  const [choosingCar, setChoosingCar] = useState(false);
  const carButton = useRef<HTMLButtonElement>(null);
  const cardPlace = useRef<SheetPlace>(undefined);
  const { go: moveSheet, toTop: sheetToTop, place: placeOfSheet, backTo: sheetBackTo } = sheet;
  const chooseCar = () => {
    cardPlace.current = placeOfSheet();
    morphSoon(loadCarPane, () => setChoosingCar(true), 'page', { dropped: () => useAppStore.getState().step !== 'route' });
  };
  useLayoutEffect(() => {
    if (choosingCar) {
      sheetToTop();
      moveSheet('full', canMorph());
    } else if (cardPlace.current !== undefined) {
      sheetBackTo(cardPlace.current);
      cardPlace.current = undefined;
      carButton.current?.focus({ preventScroll: true });
    }
  }, [choosingCar, sheetToTop, sheetBackTo, moveSheet]);
  useBackCloses(choosingCar, () => morph(() => setChoosingCar(false), 'back'));
  const carLabelId = useId();
  const formId = useId();

  // Stable between renders (until `locked` flips) so the memoized map keeps its Leaflet listeners.
  const onMapClick = useMemo(() => (locked ? undefined : (p: LatLng) => void placePoint(p)), [locked]);
  const onWaypointMove = useMemo(() => (locked ? undefined : dragSlotPoint), [locked]);

  // Over the map when the list of points is out of sight, or may be: a pin dragged on a phone, or the card folded away.
  const undoOnMap = useAppStore((s) => Boolean(s.tripUndo) && (narrow ? s.tripUndo?.from === 'map' : !cardOpen)) && !locked;

  const mapHint = locked
    ? 'Showing your imported path. Remove it to place points on the map.'
    : atPointLimit
      ? `You have reached the ${MAX_WAYPOINT_SLOTS}-point limit. Remove a stop to add another.`
      : !isFilled(slots[0])
        ? narrow
          ? 'Tap your start'
          : 'Pick your start on the map.'
        : !isFilled(slots[slots.length - 1])
          ? narrow
            ? 'Tap your destination'
            : 'Pick your destination on the map.'
          : 'Pick a spot on the map to add a stop along the way. Drag a pin to move it.';

  const optionsOn = [prefs.avoidHighways && 'no highways', prefs.avoidTolls && 'no tolls', prefs.preferTwistyRoads && 'twisty roads', locked && 'GPX route'].filter(Boolean).join(', ');
  const gpxImport = (
    <Suspense fallback={<span className="muted">Loading…</span>}>
      <GpxImport fixedPath={fixedPath} meta={gpx} onImport={onImport} onRemove={onRemoveGpx} />
    </Suspense>
  );

  return (
    <section className={`start ${cardOpen || narrow ? '' : 'is-map-only'}`} aria-labelledby="rp-title">
      <div className="start-map">
        <ScreenMap
          waypoints={slots}
          onMapClick={onMapClick}
          onWaypointMove={onWaypointMove}
          guidePath={locked ? fixedPath : undefined}
          initialCenter={location.status !== 'outside-us' ? location.position : undefined}
          height="100%"
          insetRight={narrow || !cardOpen ? 0 : CARD_INSET}
          covered={sheet.covered}
          zoomPosition={narrow ? 'topright' : 'topleft'}
          ariaLabel="Route planning map. Click to place points."
        />
        {/* On a phone the hint would cover the pins once both ends are set. */}
        {undoOnMap && <TripUndoNote className="start-hint float-card" onUndone={() => document.querySelector<HTMLElement>('.start .edge-tab')?.focus()} />}
        {!undoOnMap && !(narrow && filled.length > 1) && (
          <p className="start-hint float-card" aria-live="polite">
            {mapHint}
          </p>
        )}
      </div>

      {!narrow && <EdgeTab side="right" open={cardOpen} what="the trip form" onToggle={() => setCardOpen((o) => !o)} />}

      <div className="start-card sheet" ref={cardRef}>
        <SheetCard sheet={sheet}>
          {choosingCar && (
            <div className="start-scroll">
              <ScrollThumb />
              <Suspense fallback={<span className="spinner" role="status" aria-label="Loading" />}>
                <CarPane
                  back="Your trip"
                  onClose={(save) =>
                    morph(() => {
                      save?.();
                      setChoosingCar(false);
                    }, 'back')
                  }
                />
              </Suspense>
            </div>
          )}
          <div className="start-scroll" hidden={choosingCar}>
            <ScrollThumb />
            <div className="stack gap-xs">
              <h1 id="rp-title" className="start-title" data-peek={choosingCar ? undefined : true}>
                How to drive there, mile by mile
              </h1>
              <p className="muted start-tag">Where to accelerate, cruise, coast and brake, worked out for your car.</p>
            </div>

            <LocationBanner status={location.status} />

            <div className="field">
              <span id={carLabelId} className="label">
                Your car
              </span>
              <button
                type="button"
                className="start-pick"
                aria-describedby={carLabelId}
                ref={carButton}
                onClick={chooseCar}
                onPointerEnter={() => void loadCarPane().catch(() => undefined)}
                onFocus={() => void loadCarPane().catch(() => undefined)}
              >
                <span className={vehicle ? 'start-pick-text' : 'start-pick-text is-empty'}>{vehicle ? vehicle.label : 'Choose your car'}</span>
                <ChevronDown size={18} />
              </button>
            </div>

            <form
              id={formId}
              className="stack"
              onSubmit={form.onSubmit}
              noValidate
            >
              <TripPoints form={form} location={location} locate={locate} undoElsewhere={undoOnMap} />
              {locked && gpxImport}

              <div className="field">
                <StyleControl label="How you want to drive" />
              </div>

              <LeavingField form={form} />

              <details className="start-more" onToggle={(e) => e.currentTarget.open && setMoreOpen(true)} onPointerEnter={() => void GpxImport.preload().catch(() => undefined)}>
                <summary>
                  <strong>More options</strong>
                  {optionsOn && <span className="muted">{optionsOn}</span>}
                </summary>
                <div className="stack">
                  <TripOptions />
                  {!locked && moreOpen && gpxImport}
                </div>
              </details>
            </form>
            <AppFooter />
          </div>

          <div className={`start-foot sheet-foot ${blocker && !busy ? 'is-waiting' : ''}`} hidden={choosingCar}>
            {routes.status === 'error' && routes.error && (
              <div className="alert danger" role="alert">
                {routes.error}
              </div>
            )}
            {stale && (
              <div className="alert info" role="status">
                You changed the trip. Plan it again to update the route.
              </div>
            )}
            {!vehicle && (
              <div className="alert warn start-nocar">
                <span className="grow">
                  <strong>No car picked</strong>
                  Your plan depends on it.
                </span>
                <button type="button" className="btn" onClick={chooseCar}>
                  Pick car
                </button>
              </div>
            )}
            <button type="submit" form={formId} className="btn primary start-go" disabled={Boolean(blocker) || busy} aria-describedby="rp-go-help">
              {busy ? (
                <>
                  <span className="spinner" aria-hidden /> Finding routes and checking traffic…
                </>
              ) : (
                'Plan my drive'
              )}
            </button>
            {busy ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setSettled(arrived);
                  cancelPlanning();
                }}
              >
                Cancel
              </button>
            ) : hasPlan ? (
              <button type="button" className="btn" onClick={() => goTo('plan')}>
                Back to your drive plan
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => goTo('drives')}>
                No destination? Find a good road nearby
              </button>
            )}
            <p id="rp-go-help" className={blocker && vehicle ? 'subtle' : 'sr-only'} aria-live="polite">
              {blocker ?? (locked ? 'The plan will follow your imported route.' : 'Compares eco, fastest and fun routes with traffic.')}
            </p>
          </div>
        </SheetCard>
      </div>
    </section>
  );
}

export function LocationBanner({ status }: { status: string }) {
  if (status === 'outside-us') {
    return (
      <div className="alert danger rp-unsupported" role="alert">
        <span className="rp-unsupported-icon" aria-hidden>
          ⚠
        </span>
        <div className="stack gap-xs">
          <strong>Unsupported area: route planning works only in the United States.</strong>
          <span>
            Your location appears to be outside the US. You can still plan a drive between US addresses, but traffic,
            routing and coaching are not available where you are.
          </span>
        </div>
      </div>
    );
  }
  if (status === 'denied') {
    return (
      <div className="alert info" role="status">
        Location access is off, which is fine. Type an address or pick your start on the map.
      </div>
    );
  }
  if (status === 'unavailable') {
    return (
      <div className="alert info" role="status">
        We couldn&apos;t determine your location. Type an address or pick your start on the map.
      </div>
    );
  }
  return null;
}
