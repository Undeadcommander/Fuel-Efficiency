/**
 * The bar across the top: brand, a joined summary of the current setup (car, trip, departure, style; on Go for a drive:
 * car, area, mix, style), the three places to go, and the account. On phones the summary folds into one button and the
 * places and account into a menu.
 */
import { Suspense, useCallback, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { vehicleDisplayName } from '../engine/vehicleData/modelNames';
import { AccountControl } from '../features/account/AccountMenu';
import { useIsNarrow } from './useIsNarrow';
import { BarDropdown, CarPanel, DrivesPanel, DrivesSummary, prefetchCar, prefetchStep, prefetchStyle, prefetchTrip, StyleSettings, TripPanel } from '../lazyScreens';
import type { HealthResponse } from '../shared/api';
import { shortPlace } from '../shared/placeName';
import { EFFICIENCY_LEVELS, levelForExhilaration } from '../shared/style';
import type { VehicleProfile, Waypoint } from '../shared/types';
import { shortDeparture } from '../features/route/departure';
import { isPlanStale, useAppStore, type Step } from '../state/store';
import type { BarDropdownHandle } from './BarDropdown';
import { ChevronDown, CloseIcon, MenuIcon } from './icons';
import { goTo, stay } from './goTo';
import { ScrollThumb } from './ScrollThumb';
import { StepErrorBoundary } from './StepErrorBoundary';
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
function SummaryItem({
  part,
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
  part: Popover;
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
      data-part={part}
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

export type Popover = 'car' | 'trip' | 'leaving' | 'style' | 'area' | 'mix';
/** As long as the phone's sheet takes to go (tb-drop-out). */
const SHEET_LEAVE_MS = 120;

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
  /** On phones: the row unfolded inside the setup sheet. */
  const [row, setRow] = useState<Popover>();
  /** The place that was tapped in the phone's menu, until its screen opens. Closing the menu takes the tap back. */
  const [picked, setPicked] = useState<string>();
  const close = useCallback(() => {
    if (picked) stay();
    setPicked(undefined);
    setOpen(undefined);
  }, [picked]);
  const lastTrigger = useRef<HTMLElement | null>(null);
  // The bar has other buttons then: what is open would hang from one that is gone.
  useEffect(() => {
    lastTrigger.current = null;
    setRow(undefined);
    setOpen(undefined);
  }, [narrow]);
  // Another screen, also by Forward: nothing stays open from the last one.
  useEffect(() => {
    setRow(undefined);
    setPicked(undefined);
    setOpen(undefined);
  }, [step]);
  const sheet = useExit(open === 'setup' || open === 'menu' ? open : undefined, SHEET_LEAVE_MS);
  const root = useRef<HTMLElement>(null);
  useDismiss(Boolean(open), close, root, lastTrigger);
  const wrap = useRef<HTMLDivElement>(null);
  const dropdown = useRef<BarDropdownHandle>(null);
  /** Something was picked: the panel goes, and the keyboard is back at its button. */
  const done = useCallback(() => {
    close();
    lastTrigger.current?.focus({ preventScroll: true });
  }, [close]);
  const panelId = useId();
  const toggle = (id: Popover | 'setup' | 'menu') => (e: MouseEvent<HTMLButtonElement>) => {
    if (open !== id) dropdown.current?.beforeSwitch();
    lastTrigger.current = e.currentTarget;
    if (id === 'setup') {
      // No hover on a phone: its rows unfold smoothly only with their code there.
      prefetchCar();
      prefetchTrip();
      prefetchStyle();
    }
    setRow(undefined);
    close();
    if (open !== id) setOpen(id);
  };

  /** Opens one from elsewhere than its button. */
  const show = (part: Popover) => {
    if (narrow) return setRow(part);
    dropdown.current?.beforeSwitch();
    lastTrigger.current = root.current!.querySelector<HTMLElement>(`[data-part=${part}]`);
    lastTrigger.current?.focus({ preventScroll: true });
    setOpen(part);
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
    visit(to);
  };
  /** The trip dropdown grows into the start screen. */
  const fullScreen = () => visit('route', { kind: 'trip' });
  const target = (id: (typeof NAV)[number]['id']): Step =>
    id === 'drives' ? 'drives' : id === 'car' ? 'vehicle' : hasPlan && step !== 'plan' ? 'plan' : 'route';

  // The start card already holds the car, trip and style, so the bar leaves them out there.
  const start = step === 'route';
  const leaving = departAt ? shortDeparture(departAt, departZone) : 'Now';
  const trip = tripName(waypoints, fixedPath);

  const panel = (part: Popover) => (
    <StepErrorBoundary resetKey={part} part>
      <Suspense fallback={<span className="spinner" role="status" aria-label="Loading" />}>
        {part === 'car' ? (
          <CarPanel onDone={done} />
        ) : part === 'style' ? (
          <StyleSettings onMore={() => visit('style')} />
        ) : part === 'area' || part === 'mix' ? (
          <DrivesPanel part={part} onDone={done} />
        ) : (
          <TripPanel key={part} part={part} health={health} onDone={done} onFullScreen={fullScreen} />
        )}
      </Suspense>
    </StepErrorBoundary>
  );
  /** The car, a part of the trip or the style: opens its panel under the bar, or, inside the phone's sheet, right below itself. */
  const item = (part: Popover, label: string, value: string) => (
    <>
      <SummaryItem
        part={part}
        label={label}
        value={value}
        wide={part === 'trip' || part === 'area'}
        extra={part === 'mix'}
        room={part === 'style' && !narrow ? LEVEL_NAMES : undefined}
        expanded={(narrow ? row : open) === part}
        controls={narrow ? `${panelId}-${part}` : panelId}
        onIntent={part === 'car' ? prefetchCar : part === 'style' ? prefetchStyle : part === 'trip' || part === 'leaving' ? prefetchTrip : undefined}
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
  const styleItem = item('style', 'Style', levelName);
  const carItem = item('car', 'Car', vehicle ? carName(vehicle) : 'Choose your car');
  const items: ReactNode =
    step === 'drives' ? (
      <>
        {carItem}
        <StepErrorBoundary resetKey={step} optional>
          <Suspense fallback={null}>
            <DrivesSummary item={item} onAsk={show} />
          </Suspense>
        </StepErrorBoundary>
        {styleItem}
      </>
    ) : (
      <>
        {carItem}
        {item('trip', 'Trip', trip)}
        {item('leaving', 'Leaving', leaving)}
        {styleItem}
      </>
    );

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
              <div className="tb-summary is-rows">{items}</div>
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
        <div className="tb-summary-wrap" ref={wrap}>
          <div className="tb-summary">{items}</div>
          <StepErrorBoundary resetKey={open ?? ''} part optional={!open}>
            <Suspense fallback={null}>
              <BarDropdown open={open === 'setup' || open === 'menu' ? undefined : open} id={panelId} wrap={wrap} trigger={lastTrigger} handle={dropdown}>
                {(part) => (
                  <>
                    <ScrollThumb />
                    {panel(part)}
                  </>
                )}
              </BarDropdown>
            </Suspense>
          </StepErrorBoundary>
        </div>
      )}
      {nav}
      <AccountControl />
    </header>
  );
}
