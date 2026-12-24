/**
 * The bar across the top: brand, a joined summary of the current setup (car, trip, departure, style; on Go for a drive:
 * car, area, mix, style), the three places to go, and the account. On phones the summary folds into one button and the
 * places and account into a menu.
 */
import { Suspense, useCallback, useId, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { vehicleDisplayName } from '../engine/vehicleData/modelNames';
import { AccountControl } from '../features/account/AccountMenu';
import { useIsNarrow } from '../features/drives/useIsNarrow';
import { CarPanel, DrivesSummary, prefetchCar, prefetchStep, prefetchTrip, TripPanel } from '../lazyScreens';
import type { HealthResponse } from '../shared/api';
import { shortPlace } from '../shared/placeName';
import { EFFICIENCY_LEVELS, levelForExhilaration } from '../shared/style';
import type { VehicleProfile, Waypoint } from '../shared/types';
import { isPlanStale, useAppStore, type Step } from '../state/store';
import { ChevronDown, CloseIcon, MenuIcon } from './icons';
import { goTo, stay } from './goTo';
import { StyleSettings } from './StyleSettings';
import { Unfold } from './Unfold';
import { useDismiss } from './useDismiss';
import { useExit } from './useExit';
import { useNavMark } from './useNavMark';
import './TopBar.css';

const LEVEL_NAMES = EFFICIENCY_LEVELS.map((l) => l.name);

const NAV: ReadonlyArray<{ id: 'trip' | 'drives' | 'car'; label: string; steps: readonly Step[] }> = [
  { id: 'trip', label: 'Plan a trip', steps: ['route', 'plan'] },
  { id: 'drives', label: 'Go for a drive', steps: ['drives'] },
  { id: 'car', label: 'Your car', steps: ['vehicle', 'style'] },
];

/** "2020 Honda Civic" without the trim, which the car page shows. */
const carName = (v: VehicleProfile) => vehicleDisplayName(v.selection.year, v.selection.make, v.selection.model);

export function tripName(waypoints: readonly Waypoint[], fixedPath: boolean): string {
  const filled = waypoints.filter((w) => w.lat !== undefined && w.lng !== undefined && Number.isFinite(w.lat) && w.label);
  const from = shortPlace(filled.find((w) => w.kind === 'start')?.label);
  const to = shortPlace(filled.find((w) => w.kind === 'end')?.label);
  if (from && to) return from === to && fixedPath ? `Loop from ${from}` : `${from} to ${to}`;
  if (to) return `To ${to}`;
  return 'Where to?';
}

/** One part of the joined summary box. */
export function SummaryItem({
  label,
  value,
  onClick,
  onIntent,
  expanded,
  controls,
  wide,
  extra,
  room,
}: {
  label: string;
  value: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  /** Hovered or focused: a chance to load what a click opens. */
  onIntent?: () => void;
  expanded?: boolean;
  controls?: string;
  wide?: boolean;
  /** Left out where the bar is short. */
  extra?: boolean;
  /** Every value it can have: it stays as wide as the longest, so picking another one moves nothing in the bar. */
  room?: readonly string[];
}) {
  return (
    <button
      type="button"
      className={`tb-item ${wide ? 'is-wide' : ''} ${extra ? 'is-extra' : ''}`}
      onClick={onClick}
      onPointerEnter={onIntent}
      onFocus={onIntent}
      aria-expanded={expanded}
      aria-controls={controls}
    >
      <span className="tb-item-label">{label}</span>
      <span className="tb-item-value">{value}</span>
      {room && (
        <span className="tb-item-room" aria-hidden>
          {room.map((r) => (
            <span key={r}>{r}</span>
          ))}
        </span>
      )}
      {expanded !== undefined && <ChevronDown size={16} />}
    </button>
  );
}

function PlacesNav({ current, children }: { current: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useNavMark(ref, current);
  return (
    <nav className="tb-nav" aria-label="Main" ref={ref}>
      {children}
    </nav>
  );
}

type Popover = 'car' | 'trip' | 'leaving' | 'style';
/** The ones that unfold inside the setup sheet on phones. */
type BarPanel = Exclude<Popover, 'style'>;
/** As long as the closing animation in TopBar.css. */
const LEAVE_MS = 120;
/** In the phone's menu: the highlight reaches the place that was tapped before the menu closes. */
const TAP_MS = 240;

export function TopBar({ health }: { health?: HealthResponse }) {
  const narrow = useIsNarrow();
  const step = useAppStore((s) => s.step);
  const vehicle = useAppStore((s) => s.vehicle);
  const waypoints = useAppStore((s) => s.waypoints);
  const fixedPath = useAppStore((s) => Boolean(s.fixedPath?.length));
  const departAt = useAppStore((s) => s.departAt);
  const departZone = useAppStore((s) => s.departTimeZone);
  const levelName = useAppStore((s) => levelForExhilaration(s.style.exhilaration).name);
  // A plan for an edited trip is not reachable until it is re-planned.
  const hasPlan = useAppStore((s) => Boolean(s.plan && s.routes.scored.length) && !isPlanStale(s));

  const [open, setOpen] = useState<Popover | 'setup' | 'menu'>();
  /** Where the open popover's button starts, px from the summary's left edge. */
  const [openAt, setOpenAt] = useState(0);
  /** On phones: the row unfolded inside the setup sheet. */
  const [row, setRow] = useState<BarPanel>();
  /** The place that was tapped in the phone's menu, until its screen opens. Closing the menu takes the tap back. */
  const [picked, setPicked] = useState<string>();
  const close = useCallback(() => {
    if (picked) stay();
    setPicked(undefined);
    setOpen(undefined);
  }, [picked]);
  const popover = useExit(open === 'setup' || open === 'menu' ? undefined : open, LEAVE_MS);
  const sheet = useExit(open === 'setup' || open === 'menu' ? open : undefined, LEAVE_MS);
  const root = useRef<HTMLElement>(null);
  const lastTrigger = useRef<HTMLElement | null>(null);
  useDismiss(Boolean(open), close, root, lastTrigger);
  const panelId = useId();
  const toggle = (id: Popover | 'setup' | 'menu') => (e: MouseEvent<HTMLButtonElement>) => {
    lastTrigger.current = e.currentTarget;
    setOpenAt(e.currentTarget.offsetLeft);
    if (id === 'setup') {
      // No hover on a phone: its rows unfold smoothly only with their code there.
      prefetchCar();
      prefetchTrip();
    }
    setRow(undefined);
    close();
    if (open !== id) setOpen(id);
  };

  const shut = () => {
    setPicked(undefined);
    setOpen(undefined);
  };
  const visit = (to: Step, options?: Parameters<typeof goTo>[2]) => {
    if (to !== step) return goTo(to, shut, options);
    stay(); // back to where we are, while another screen was still on its way
    shut();
  };
  const pick = (id: string, to: Step) => {
    if (narrow && to !== step) setPicked(id);
    visit(to, { afterMs: narrow ? TAP_MS : 0 });
  };
  /** The trip dropdown grows into the start screen. */
  const fullScreen = () => visit('route', { kind: 'trip' });
  const target = (id: (typeof NAV)[number]['id']): Step =>
    id === 'drives' ? 'drives' : id === 'car' ? 'vehicle' : hasPlan && step !== 'plan' ? 'plan' : 'route';

  // The start card already holds the car, trip and style, so the bar leaves them out there.
  const start = step === 'route';
  const leaving = departAt
    ? new Date(departAt).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', ...(departZone ? { timeZone: departZone } : {}) })
    : 'Now';
  const trip = tripName(waypoints, fixedPath);

  const styleItem = <SummaryItem label="Style" value={levelName} room={LEVEL_NAMES} expanded={open === 'style'} controls={panelId} onClick={toggle('style')} />;
  const panel = (part: BarPanel) => (
    <Suspense fallback={<span className="spinner" role="status" aria-label="Loading" />}>
      {part === 'car' ? <CarPanel onDone={close} /> : <TripPanel key={part} part={part} onDone={close} onFullScreen={fullScreen} />}
    </Suspense>
  );
  /** The car or a part of the trip: opens its panel under the bar, or, inside the phone's sheet, right below itself. */
  const item = (part: BarPanel, label: string, value: string) => (
    <>
      <SummaryItem
        label={label}
        value={value}
        wide={part === 'trip'}
        expanded={(narrow ? row : open) === part}
        controls={narrow ? `${panelId}-${part}` : panelId}
        onIntent={part === 'car' ? prefetchCar : prefetchTrip}
        onClick={narrow ? () => setRow((r) => (r === part ? undefined : part)) : toggle(part)}
      />
      {narrow && (
        <Unfold open={row === part}>
          <div className="tb-row-panel" id={`${panelId}-${part}`}>
            {panel(part)}
          </div>
        </Unfold>
      )}
    </>
  );
  const carItem = item('car', 'Car', vehicle ? carName(vehicle) : 'Choose your car');
  const items: ReactNode =
    step === 'drives' ? (
      <>
        {carItem}
        <Suspense fallback={null}>
          <DrivesSummary onAct={close} />
        </Suspense>
      </>
    ) : (
      <>
        {carItem}
        {item('trip', 'Trip', trip)}
        {item('leaving', 'Leaving', leaving)}
      </>
    );
  const settings = <StyleSettings health={health} onMore={() => visit('style')} />;

  const place = picked ?? NAV.find((n) => n.steps.includes(step))?.id ?? '';
  const nav = (
    <PlacesNav current={place}>
      {NAV.map((n) => {
        const on = n.id === place;
        const to = target(n.id);
        return (
          <button
            key={n.id}
            type="button"
            className="tb-nav-item"
            aria-current={on ? 'page' : undefined}
            onClick={() => pick(n.id, to)}
            onPointerEnter={() => prefetchStep(to)}
            onFocus={() => prefetchStep(to)}
          >
            {n.label}
          </button>
        );
      })}
    </PlacesNav>
  );
  const brand = (
    <button type="button" className="tb-brand" onClick={() => visit('route')} aria-label="Throttle Coach, start">
      <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={36} height={36} />
      <span className="tb-brand-name">Throttle Coach</span>
    </button>
  );

  if (narrow) {
    return (
      <header className="topbar is-narrow" ref={root}>
        {brand}
        {start ? (
          <span className="tb-fill" />
        ) : (
          <button type="button" className="tb-compact" aria-expanded={open === 'setup'} aria-controls={panelId} onClick={toggle('setup')}>
            <span className="tb-compact-main">{step === 'drives' ? 'Go for a drive' : step === 'plan' ? trip : vehicle ? carName(vehicle) : 'Your car'}</span>
            <span className="tb-compact-sub">
              {step === 'vehicle' || step === 'style' ? `${levelName} style` : `${vehicle ? vehicle.selection.model : 'No car'}, ${levelName}`}
            </span>
            <ChevronDown size={16} />
          </button>
        )}
        <button
          type="button"
          className="tb-menu"
          aria-label={open === 'menu' ? 'Close menu' : 'Menu'}
          aria-expanded={open === 'menu'}
          aria-controls={panelId}
          onClick={toggle('menu')}
        >
          {open === 'menu' ? <CloseIcon /> : <MenuIcon />}
        </button>
        {sheet.shown && (
          <div className={`tb-sheet is-${sheet.shown} ${sheet.leaving ? 'is-closing' : ''}`} id={panelId} inert={sheet.leaving}>
            {sheet.shown === 'menu' ? (
              <>
                {nav}
                <div className="tb-sheet-account">
                  <AccountControl />
                </div>
              </>
            ) : (
              <>
                <div className="tb-summary is-rows">{items}</div>
                {settings}
              </>
            )}
          </div>
        )}
      </header>
    );
  }

  return (
    <header className="topbar" ref={root}>
      {brand}
      {start ? (
        <span className="tb-fill" />
      ) : (
        <div className="tb-summary-wrap">
          <div className="tb-summary">
            {items}
            {styleItem}
          </div>
          {popover.shown && (
            <div
              key={popover.shown}
              className={`tb-popover is-${popover.shown} ${popover.leaving ? 'is-closing' : ''}`}
              id={panelId}
              style={{ '--tb-at': `${openAt}px` } as CSSProperties}
              inert={popover.leaving}
            >
              {popover.shown === 'style' ? settings : panel(popover.shown)}
            </div>
          )}
        </div>
      )}
      {nav}
      <AccountControl />
    </header>
  );
}
