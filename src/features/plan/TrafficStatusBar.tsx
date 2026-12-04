/** WORKSTREAM C: where the traffic data comes from, when it was fetched, and a manual refresh. */
import type { TrafficSource } from '../../shared/types';
import { clockTime } from './planFormat';

export interface TrafficStatusBarProps {
  source?: TrafficSource;
  fetchedAt?: string;
  departAt?: string;
  /** Route start zone, used to show the departure time. */
  timeZone?: string;
  autoRefresh: boolean;
  refreshing: boolean;
  refreshCooldown?: boolean;
  warnings: string[];
  onRefresh: () => void;
}

export function TrafficStatusBar({ source, fetchedAt, departAt, timeZone, autoRefresh, refreshing, refreshCooldown = false, warnings, onRefresh }: TrafficStatusBarProps) {
  const fetchedClock = clockTime(fetchedAt);
  // "fetched at" is the viewer's own clock; say so when the route is in another time zone.
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const time = fetchedClock && timeZone && timeZone !== deviceZone ? `${fetchedClock} your time` : fetchedClock;
  let text: string;
  let badge: 'ok' | 'info' | 'warn';
  if (source === 'tomtom-live') {
    text = `Live traffic${time ? ` updated ${time}` : ''} · auto-refresh ${autoRefresh ? 'on' : 'off'}`;
    badge = 'ok';
  } else if (source === 'tomtom-predicted') {
    const dep = departAt ? new Date(departAt) : undefined;
    const when =
      dep && !Number.isNaN(dep.getTime())
        ? dep.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}) })
        : undefined;
    text = `Predicted traffic${when ? ` for a ${when} departure` : ''}${time ? ` · fetched ${time}` : ''}`;
    badge = 'info';
  } else {
    text = `Simulated traffic${time ? ` · generated ${time}` : ''}: add a TomTom key for live traffic`;
    badge = 'warn';
  }
  return (
    <div className="stack gap-sm">
      <div className="traffic-bar row wrap between">
        <span className="row gap-sm wrap" role="status" aria-live="polite">
          <span className={`badge ${badge}`}>● {source === 'tomtom-live' ? 'Live' : source === 'tomtom-predicted' ? 'Predicted' : 'Simulated'}</span>
          <span className="muted">{refreshing ? 'Checking traffic…' : text}</span>
        </span>
        <button
          type="button"
          className="btn sm"
          onClick={onRefresh}
          disabled={refreshing || refreshCooldown}
          title={refreshCooldown && !refreshing ? 'Recently refreshed — wait 30 s before refreshing again' : undefined}
        >
          {refreshing ? <span className="spinner" aria-hidden /> : null}
          {refreshing ? 'Refreshing…' : 'Refresh traffic now'}
        </button>
      </div>
      {warnings.map((w) => (
        <div key={w} className="alert warn" role="note">
          {w}
        </div>
      ))}
    </div>
  );
}
