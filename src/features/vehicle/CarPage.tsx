/**
 * "Your car". Like the other places, cards over a map (of the current trip, if there is one): the car, what
 * each driving style costs in it and how to accelerate in one, the picked section (tips, tuning, fuel log, how it is
 * modeled) in the one beside it. On a phone both are one sheet, where a section opens as a page of its own. Without a car
 * it asks for one.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { buildCoachReport, compareLevels, CRUISE_BAND_LIMIT_MPH, estimateStyle, launchGuide } from '../../engine/coach';
import { bandText, ratingSource, vehicleConfidence } from '../../engine/vehicleData/confidence';
import { vehicleDisplayName } from '../../engine/vehicleData/modelNames';
import { MIN_LOG_ENTRIES, carKey, usableEntries } from '../../engine/vehicleData/tuning';
import { levelById } from '../../shared/style';
import type { VehicleProfile } from '../../shared/types';
import { AppFooter } from '../../shell/AppFooter';
import { useBackCloses } from '../../shell/backCloses';
import { ChevronLeft, ChevronRight } from '../../shell/icons';
import { EdgeTab } from '../../shell/MapToggle';
import { SheetCard, useSheet, type SheetPlace } from '../../shell/Sheet';
import { useFloatingCards } from '../../shell/useFloatingCards';
import { useOwnerData } from '../../state/ownerData';
import { isPlanStale, useAppStore } from '../../state/store';
import { CarTips } from '../coach/CarTips';
import { LaunchPanel } from '../coach/LaunchPanel';
import { ScrollThumb } from '../../shell/ScrollThumb';
import { StyleFeel } from '../../shell/StyleFeel';
import { LevelBars, LevelTable } from '../coach/LevelBars';
import { useIsNarrow } from '../../shell/useIsNarrow';
import { goTo } from '../../shell/goTo';
import { canMorph, morph } from '../../shell/morph';
import { ScreenMap } from '../map/LazyRouteMap';
import { CarChooser } from './CarChooser';
import { CarFigures } from './CarFigures';
import { CarModel } from './CarModel';
import { CarPane } from './CarPane';
import { FuelLog } from './FuelLog';
import { carTipsRequested, clearCarTipsRequest } from './openTips';
import { TuneMyCar } from './TuneMyCar';
import { canUpdateCar } from './UpdateCar';
import { DRIVETRAIN_LABEL, POWERTRAIN_LABEL, TRANSMISSION_LABEL } from './vehicleUi';
import '../../styles/later.css';
import './CarPage.css';

type Listed = 'tips' | 'tune' | 'log' | 'model';
/** `change` and `update`: forms for the car itself, opened with the buttons above the list. */
type Section = Listed | 'change' | 'update';
/** The sheet's handle, which stays over the top of its content (Sheet.css). */
const GRAB_H = 24;
type Covered = { left: number; top: number; bottom: number };

/** How far the cards reach from the left on a desktop, px: with a car, and without. */
const CARDS_W = 1096;
const EMPTY_W = 676;
/** On a desktop: below the top row, clear of the cards if that leaves the map a useful width. */
const beside = (cards: number, room: Room): Covered => ({ left: room === 'none' ? 0 : cards, top: 156, bottom: 16 });

/** Less open map than this beside the cards (px) is only a backdrop: it stays where it was. */
const BACKDROP_ROOM = 560;
type Room = 'none' | 'some' | 'plenty';
const onResize = (f: () => void) => {
  window.addEventListener('resize', f);
  return () => window.removeEventListener('resize', f);
};
/** How much of the map the cards leave open, also after the window changed size. */
const useRoomBeside = (cards: number): Room =>
  useSyncExternalStore(onResize, () => {
    const room = window.innerWidth - cards;
    return room < 320 ? 'none' : room < BACKDROP_ROOM ? 'some' : 'plenty';
  });

/** What the cards lie on: the map of the trip, as on the other screens. `cards`: how much of its width they cover. */
function CarMap({ covered, cards }: { covered: Covered; cards: number }) {
  const narrow = useIsNarrow();
  const room = useRoomBeside(cards);
  const waypoints = useAppStore((s) => s.waypoints);
  const stale = useAppStore(isPlanStale);
  const scored = useAppStore((s) => s.routes.scored);
  const selected = useAppStore((s) => s.plan?.routeId ?? s.routes.selectedRouteId);
  const routes = useMemo(() => (stale ? [] : scored.map((s) => s.route)), [stale, scored]);
  return (
    <div className="ws-map">
      <ScreenMap
        waypoints={waypoints}
        routes={routes}
        selectedRouteId={selected}
        covered={covered}
        backdrop={narrow || room !== 'plenty'}
        zoomPosition="topright"
        showTraffic={false}
        showLegend={false}
        height="100%"
        ariaLabel={routes.length ? 'Map of your trip' : 'Map'}
      />
    </div>
  );
}

export function CarPage() {
  const vehicle = useAppStore((s) => s.vehicle);
  return vehicle ? <CarDetails vehicle={vehicle} /> : <CarEmpty />;
}

function CarEmpty() {
  const setVehicle = useAppStore((s) => s.setVehicle);
  const narrow = useIsNarrow();
  const panelRef = useRef<HTMLDivElement>(null);
  const sheet = useSheet(panelRef, narrow);
  const room = useRoomBeside(EMPTY_W);
  const covered = useMemo(() => sheet.covered ?? beside(EMPTY_W, room), [sheet.covered, room]);
  return (
    <div className="ws ws-float carpage is-empty">
      <div className="ws-panel sheet" ref={panelRef}>
        <ScrollThumb />
        <SheetCard sheet={sheet}>
          <div className="ws-pad stack">
            <h1 className="ws-title" tabIndex={-1} data-peek>
              Which car do you drive?
            </h1>
            <p className="muted">Any car, any year. The advice is worked out for its weight, shape and engine.</p>
            <CarChooser onPick={(car) => morph(() => setVehicle(car), 'screen')} />
          </div>
          <AppFooter />
        </SheetCard>
      </div>
      <CarMap covered={covered} cards={EMPTY_W} />
    </div>
  );
}

/** "2.0 L, 6-speed automatic, rear-wheel drive" */
function specLine(v: VehicleProfile): string {
  const lower = (s: string) => (s === 'CVT' ? s : s.charAt(0).toLowerCase() + s.slice(1));
  const hybrid = v.powertrain === 'hybrid' || v.powertrain === 'plugin-hybrid';
  const engine = v.epa?.displacementL ? `${v.epa.displacementL.toFixed(1)} L${v.forcedInduction ? (v.epa.supercharged ? ' supercharged' : ' turbo') : ''}` : '';
  const gearbox =
    v.transmission === 'single-speed'
      ? ''
      : v.transmission === 'cvt'
        ? hybrid
          ? 'eCVT'
          : 'CVT'
        : `${v.gears ? `${v.gears}-speed ` : ''}${lower(TRANSMISSION_LABEL[v.transmission])}`;
  const power = v.powertrain === 'gas' && engine ? '' : lower(POWERTRAIN_LABEL[v.powertrain]);
  const line = [power, engine, gearbox, lower(DRIVETRAIN_LABEL[v.drivetrain])].filter(Boolean).join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function CarDetails({ vehicle }: { vehicle: VehicleProfile }) {
  const step = useAppStore((s) => s.step);
  const style = useAppStore((s) => s.style);
  const prices = useAppStore((s) => s.prices);
  const setExhilaration = useAppStore((s) => s.setExhilaration);
  const setVehicle = useAppStore((s) => s.setVehicle);
  const setStep = useAppStore((s) => s.setStep);
  const logged = useOwnerData((s) => usableEntries(s.fuelLog[carKey(vehicle)]).length);

  const [section, setSection] = useState<Section>('tips');
  const narrow = useIsNarrow();
  /** On a phone: the section is open in place of the car. */
  const [page, setPage] = useState(carTipsRequested);
  /** Folded away for more map (on a desktop). */
  const [cardsOpen, setCardsOpen] = useState(true);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const sheet = useSheet(panelRef, narrow);
  const { go: moveSheet, toTop: sheetToTop, place: placeOfSheet, backTo: sheetBackTo } = sheet;
  useFloatingCards(rootRef, mainRef, section, !narrow);
  const cards = cardsOpen ? CARDS_W : 0;
  const room = useRoomBeside(cards);
  const covered = useMemo(() => sheet.covered ?? beside(cards, room), [sheet.covered, cards, room]);
  useEffect(clearCarTipsRequest, []);
  const moveFocus = useRef(false);
  const reveal = useCallback(() => {
    const el = mainRef.current;
    if (!el || !moveFocus.current) return;
    moveFocus.current = false;
    el.scrollTo?.({ top: 0 });
    el.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
  }, []);
  /** Where the car's own page was when a section was opened from it. */
  const carPlace = useRef<SheetPlace>(undefined);
  /** The one opened last, whose button gets the focus back. */
  const opened = useRef<Section>('tips');
  /** What was there before one of the forms. */
  const [before, setBefore] = useState<Listed>('tips');
  const open = (next: Section) => {
    moveFocus.current = true;
    opened.current = next;
    if (next === section && !narrow) return reveal();
    carPlace.current = placeOfSheet();
    morph(() => {
      if (section !== 'change' && section !== 'update') setBefore(section);
      setSection(next);
      setPage(true);
    }, 'page');
  };
  const refocus = useRef(false);
  const focusOpener = useCallback(() => panelRef.current?.querySelector<HTMLElement>(`[data-section="${opened.current}"]`)?.focus({ preventScroll: true }), []);
  /** Back to the car, on a desktop to the section that was there before the form. */
  const leave = (save?: () => void) => {
    refocus.current = !narrow;
    morph(
      () => {
        save?.();
        setPage(false);
        if (section === 'change' || section === 'update') setSection(before);
      },
      save && !narrow ? 'car' : 'back',
    );
  };
  // Another car from the top bar (or another device) while a form is open: that form is about the car before it.
  const key = carKey(vehicle);
  const shownKey = useRef(key);
  useLayoutEffect(() => {
    if (shownKey.current === key) return;
    shownKey.current = key;
    if (section !== 'change' && section !== 'update') return;
    setPage(false);
    setSection(before);
  }, [key, section, before]);
  useEffect(() => {
    if (refocus.current) {
      mainRef.current?.scrollTo?.({ top: 0 });
      focusOpener();
    }
    refocus.current = false;
    reveal();
  }, [section, page, reveal, focusOpener]);
  const onPage = narrow && page;
  useBackCloses(onPage || section === 'change' || section === 'update', () => leave());
  const wasOnPage = useRef(false);
  useLayoutEffect(() => {
    if (onPage === wasOnPage.current) return;
    wasOnPage.current = onPage;
    if (onPage) {
      // Something to read or fill in: it gets the whole sheet.
      sheetToTop();
      moveSheet('full', canMorph());
    } else {
      focusOpener();
      if (carPlace.current === undefined) moveSheet('half', canMorph());
      else sheetBackTo(carPlace.current);
    }
  }, [onPage, sheetToTop, sheetBackTo, moveSheet, focusOpener]);
  // "Compare all five styles" elsewhere opens the 'style' step: this page, at the comparison.
  const stylesRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (step !== 'style') return;
    if (onPage) {
      setPage(false); // and again once the car is back
      return;
    }
    setCardsOpen(true);
    const scroller = panelRef.current;
    const styles = stylesRef.current;
    if (scroller && styles) sheetBackTo({ at: 'full', top: scroller.scrollTop + styles.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (narrow ? GRAB_H : 0) });
    setStep('vehicle'); // so that asking again works
  }, [step, onPage, narrow, sheetBackTo, setStep]);

  const conf = vehicleConfidence(vehicle);
  // The level comparison doesn't depend on the style: compute it once per car and prices and reuse it in the report.
  const rows = useMemo(() => compareLevels(vehicle, prices), [vehicle, prices]);
  const report = useMemo(() => buildCoachReport(vehicle, style, prices, rows), [vehicle, style, prices, rows]);
  const now = useMemo(() => estimateStyle(vehicle, style.exhilaration, prices), [vehicle, style.exhilaration, prices]);
  const launch = useMemo(() => launchGuide(vehicle, style.exhilaration, prices), [vehicle, style.exhilaration, prices]);

  const unit = now.ratingUnit;
  const fuel = vehicle.powertrain === 'electric' ? 'energy' : 'fuel';
  const source = ratingSource(vehicle);
  const { year, make, model, trim } = vehicle.selection;
  const name = vehicleDisplayName(year, make, model);
  const needsRatings = conf.upgrade?.id === 'enter-ratings' ? conf.upgrade : undefined;

  const menu: Array<{ id: Listed; name: string; note: string }> = [
    { id: 'tips', name: `Tips for your ${model}`, note: 'Every tip, most fuel saved first' },
    { id: 'tune', name: 'Tune for my car', note: conf.tier < 2 ? 'Add power, weight and tires for exact numbers' : 'Power, weight, features and tires' },
    {
      id: 'log',
      name: 'Fuel log',
      note:
        logged >= MIN_LOG_ENTRIES
          ? `${logged} entries, estimates corrected`
          : logged
            ? `${MIN_LOG_ENTRIES - logged} more to correct the estimates`
            : `Log ${MIN_LOG_ENTRIES} fill-ups to correct the estimates`,
    },
    { id: 'model', name: 'How we modeled your car', note: conf.label },
  ];

  const sections: ReactNode = (
    <>
      {section === 'tips' && <CarTips report={report} carName={model} />}
      {section === 'tune' && <TuneMyCar vehicle={vehicle} />}
      {section === 'log' && <FuelLog vehicle={vehicle} />}
      {section === 'model' && <CarModel vehicle={vehicle} overview={report.overview} onForget={() => morph(() => setVehicle(undefined), 'screen')} />}
      {(section === 'change' || section === 'update') && (
        <CarPane key={section} update={section === 'update'} back={narrow ? undefined : menu.find((m) => m.id === before)?.name} onClose={leave} />
      )}
      <AppFooter />
    </>
  );
  const nav = (
    <nav aria-label="Your car" className="car-nav">
      {menu.map((m) => (
        <button key={m.id} type="button" className="link-row" data-section={m.id} aria-current={narrow ? undefined : m.id === section} onClick={() => open(m.id)}>
          <span className="link-row-text">
            <strong>{m.name}</strong>
            <span className="muted">{m.note}</span>
          </span>
          <ChevronRight size={20} />
        </button>
      ))}
    </nav>
  );
  const car = (
    <>
      <section className="car-block is-first" aria-labelledby="car-name">
        <div>
          <h1 id="car-name" className="ws-title" tabIndex={-1} data-peek>
            {name}
          </h1>
          <p>{specLine(vehicle)}</p>
          {trim && <p className="muted">{trim}</p>}
        </div>
        <CarFigures vehicle={vehicle} large />
        <div className="car-actions">
          <button type="button" className="btn" data-section="change" aria-current={!narrow && section === 'change' ? true : undefined} onClick={() => open('change')}>
            Change car
          </button>
          {canUpdateCar(vehicle) && (
            <button type="button" className="btn" data-section="update" aria-current={!narrow && section === 'update' ? true : undefined} onClick={() => open('update')}>
              Update your car
            </button>
          )}
          {needsRatings && <p className="muted">{needsRatings.detail}</p>}
        </div>
      </section>

      {nav}

      <section className="car-block" aria-labelledby="car-styles" ref={stylesRef}>
        <div>
          <h2 id="car-styles">How your style changes {fuel} use</h2>
          <p className="muted">The same {model} on the same roads, driven five ways. Pick the one you want.</p>
        </div>
        <LevelBars rows={rows} fuel={fuel} selectedId={style.levelId} onSelect={setExhilaration} />
        <div className="car-style-feel">
          <h3>Driving {levelById(style.levelId).name}</h3>
          <StyleFeel levelId={style.levelId} />
        </div>
        <p className="car-style-note">
          A real trip also depends on the route, traffic, lights and hills.{' '}
          <button type="button" className="text-link" onClick={() => goTo('route')}>
            Plan a trip
          </button>{' '}
          to see its {unit} and cost.
        </p>
        <details className="car-more">
          <summary>Average {unit} and cost</summary>
          <p>
            Everyday averages for this car, worked out from {source === 'epa' ? 'its EPA rating' : source === 'owner' ? 'the ratings you entered' : 'an estimated rating'} and your {fuel} price. They are not a
            forecast for any one trip.
          </p>
          <LevelTable rows={rows} conf={conf} unit={unit} selectedId={style.levelId} />
          <p>{report.tradeoff}</p>
          <p>
            Driving {levelById(style.levelId).name}, expect {bandText(now.expectedMpg.city, conf)} {unit} in the city and {bandText(now.expectedMpg.highway, conf)} on the highway, cruising
            at {now.highwayCruiseMph.min}-{now.highwayCruiseMph.max} mph where the limit is {CRUISE_BAND_LIMIT_MPH}.
          </p>
        </details>
      </section>

      <LaunchPanel guide={launch} text={report.accelerationGuide} />
    </>
  );

  return (
    <div className={`ws ws-float carpage ${cardsOpen || narrow ? '' : 'is-map-only'}`} ref={rootRef}>
      <div className="ws-panel sheet car-panel" ref={panelRef}>
        <ScrollThumb />
        <SheetCard sheet={sheet}>
          {onPage ? (
            <div className="car-main is-page" ref={mainRef}>
              <h1 className="sr-only">Your car</h1>
              <button type="button" className="ws-back" onClick={() => leave()}>
                <ChevronLeft size={18} /> {name}
              </button>
              {sections}
            </div>
          ) : (
            car
          )}
        </SheetCard>
      </div>
      {!narrow && (
        <div className="car-main" ref={mainRef}>
          <ScrollThumb />
          {sections}
        </div>
      )}
      <CarMap covered={covered} cards={cards} />
      {!narrow && <EdgeTab side="left" open={cardsOpen} what="your car" onToggle={() => setCardsOpen((o) => !o)} />}
    </div>
  );
}
