/**
 * The top bar's Leaving dropdown: a tap on a time is all it takes. It closes, and a plan on screen updates at once;
 * without one the time is kept for when the drive is planned.
 */
import { useId, useMemo, useState } from 'react';
import type { HealthResponse } from '../../shared/api';
import { CheckIcon, ChevronDown } from '../../shell/icons';
import { CalendarIcon, RefreshIcon } from '../../shell/menuIcons';
import { SwitchRow } from '../../shell/SwitchRow';
import { isPlanStale, TRAFFIC_REFRESH_MS, useAppStore } from '../../state/store';
import {
  defaultDepartTime,
  departureProblem,
  fromZonedInputValue,
  shortDeparture,
  toZonedInputValue,
  zoneAbbreviation,
} from './departure';
import { usePlannerUi } from './plannerStore';
import { quickTimes } from './quickTimes';
import { useTripForm } from './TripFields';
import { isFilled } from './waypoints';

export function LeavingPanel({ health, onDone }: { health?: HealthResponse; onDone: () => void }) {
  const { slots, blocker, departIssue, departZone: zone, zonePending } = useTripForm({ zone: true });
  const departAt = useAppStore((s) => s.departAt);
  const autoRefresh = useAppStore((s) => s.trafficAutoRefresh);
  const setAutoRefresh = useAppStore((s) => s.setTrafficAutoRefresh);
  const inputId = useId();
  // The list stays as it was when opened: times must not move under a finger. (Left open for long, a tap on a time that
  // has passed renews it.)
  const [openedAt, setOpenedAt] = useState(() => new Date());
  const times = useMemo(() => quickTimes(openedAt, zone), [openedAt, zone]);
  const picked = times.findIndex((t) => t.iso === departAt);
  /** Typed, not used until "Leave then": half a date must not re-plan the drive. */
  const [typed, setTyped] = useState<string>();
  const [tried, setTried] = useState(false);
  const shown = typed ?? toZonedInputValue(departAt ? new Date(departAt) : defaultDepartTime(openedAt), zone);
  const custom = fromZonedInputValue(shown, zone);
  const problem = tried ? departureProblem(custom) : undefined;

  const leave = (iso: string | undefined) => {
    if (iso && departureProblem(iso)) return setOpenedAt(new Date());
    const { setDepartAt, planRoutes } = useAppStore.getState();
    usePlannerUi.getState().setDepartMode(iso ? 'at' : 'now');
    setDepartAt(iso);
    const s = useAppStore.getState();
    // The first plan may still be loading, or have failed: it starts over with the new time.
    // Whatever was wrong with the old time no longer matters; anything else still does.
    const canPlan = !blocker || blocker === departIssue;
    if (s.step === 'plan' && canPlan && (isPlanStale(s) || !s.routes.response)) void planRoutes();
    onDone();
  };

  return (
    <div className="leaving-panel stack">
      <h2 className="sr-only">When you leave</h2>
      <div role="group" aria-label="Departure time">
        {times.map((t, i) => (
          <button key={t.label} type="button" className="tb-row leaving-time" aria-pressed={i === picked} disabled={t.wall && zonePending} onClick={() => leave(t.iso)}>
            <span className="tb-row-text">{t.label}</span>
            <span className="leaving-clock">
              {t.iso ? !zonePending && new Date(t.iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone }) : 'Live traffic'}
            </span>
            <CheckIcon size={18} />
          </button>
        ))}
      </div>
      {/* There while the zone is looked up too: a line that comes later would push the card's end down. */}
      {slots[0] && isFilled(slots[0]) && (
        <p className="subtle leaving-note">
          {zonePending ? 'Local time at your start.' : zone ? `Local time at your start (${zoneAbbreviation(zone, openedAt)}).` : 'Times are in this device’s time zone.'}
        </p>
      )}
      {departIssue && departAt && (
        <p className="ai-error leaving-note" role="alert">
          {departIssue}
        </p>
      )}
      <hr className="divider" />
      <details className="tb-fold">
        <summary className={`tb-row ${picked < 0 ? 'is-picked' : ''}`}>
          <CalendarIcon />
          <span className="tb-row-text">Pick a date and time</span>
          {picked < 0 && departAt && <span className="leaving-clock">{shortDeparture(departAt, zone)}</span>}
          <ChevronDown size={16} />
        </summary>
        <form
          className="tb-fold-in rise stack gap-sm"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTried(true);
            if (!departureProblem(custom)) leave(custom);
          }}
        >
          <label className="sr-only" htmlFor={inputId}>
            Departure date and time
          </label>
          <input
            id={inputId}
            className="input"
            type="datetime-local"
            min={toZonedInputValue(openedAt, zone)}
            value={shown}
            onChange={(e) => {
              setTyped(e.target.value);
              setTried(false);
            }}
            aria-invalid={Boolean(problem) || undefined}
            aria-describedby={problem ? `${inputId}-e` : undefined}
          />
          {problem && (
            <span id={`${inputId}-e`} className="ai-error" role="alert">
              {problem}
            </span>
          )}
          <button type="submit" className="btn primary" disabled={zonePending}>
            Leave then
          </button>
        </form>
      </details>
      <div className="leaving-refresh">
        <RefreshIcon />
        <SwitchRow
          title="Re-check traffic"
          detail={departAt ? 'Paused: a later start uses predicted traffic' : `Every ${Math.round(TRAFFIC_REFRESH_MS / 60_000)} min while this tab is open`}
          checked={autoRefresh}
          onChange={setAutoRefresh}
        />
      </div>
      {health && !health.tomtomConfigured && (
        <p className="alert warn" title="Add TOMTOM_API_KEY to .env for live traffic">
          Traffic is simulated on this server.
        </p>
      )}
    </div>
  );
}
