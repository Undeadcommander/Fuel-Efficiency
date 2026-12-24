/** WORKSTREAM C: the candidate routes as a radio list, best for the user's style first. */
import type { KeyboardEvent } from 'react';
import { unknownControlSpans, validControls } from '../../engine/cues/features';
import { isLight } from '../../shared/signals';
import type { ScoredRoute, TrafficControl, VehicleProfile } from '../../shared/types';
import { formatDuration, formatMiles } from '../../shared/units';
import { costBandText, fuelBandText, mpgBandText } from './planFormat';

export interface RouteComparisonProps {
  scored: ScoredRoute[];
  selectedRouteId?: string;
  vehicle?: VehicleProfile;
  onSelect: (routeId: string) => void;
}

function delayText(delayS: number) {
  if (delayS < 60) return <span>No delays</span>;
  const min = Math.round(delayS / 60);
  return <span className={min >= 10 ? 'route-delay is-long' : 'route-delay'}>+{min} min traffic</span>;
}

function summarizeRouteControls(controls: TrafficControl[]): string {
  let lights = 0;
  let stops = 0;
  let yields = 0;
  for (const c of controls) {
    if (isLight(c.kind)) lights++;
    else if (c.kind === 'stop-sign' || c.kind === 'all-way-stop') stops++;
    else if (c.kind === 'yield') yields++;
  }
  const parts: string[] = [];
  parts.push(`${lights} ${lights === 1 ? 'light' : 'lights'}`);
  parts.push(`${stops} ${stops === 1 ? 'stop sign' : 'stop signs'}`);
  if (yields > 0) parts.push(`${yields} ${yields === 1 ? 'yield' : 'yields'}`);
  return parts.join(' · ');
}

export function RouteComparison({ scored, selectedRouteId, vehicle, onSelect }: RouteComparisonProps) {
  if (scored.length === 0) return null;

  const onKey = (e: KeyboardEvent<HTMLDivElement>, i: number) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect(scored[i].route.id);
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
      const next = (i + dir + scored.length) % scored.length;
      onSelect(scored[next].route.id);
      const el = (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined) ?? undefined;
      el?.focus();
    }
  };

  return (
    <div className="route-cards" role="radiogroup" aria-label="Route options">
      {scored.map((s, i) => {
        const selected = s.route.id === selectedRouteId;
        return (
          <div
            key={s.route.id}
            role="radio"
            aria-checked={selected}
            tabIndex={selected || (!selectedRouteId && i === 0) ? 0 : -1}
            className={`route-card ${selected ? 'selected' : ''}`}
            onClick={() => onSelect(s.route.id)}
            onKeyDown={(e) => onKey(e, i)}
          >
            <span className="route-radio" aria-hidden />
            <div className="route-main">
              <div className="route-top">
                <strong className="route-label">{s.route.label}</strong>
                <strong className="route-time">{formatDuration(s.timeS)}</strong>
              </div>
              <div className="route-line muted">
                <span>
                  {mpgBandText(vehicle, s.fuel.mpg)}, fun {Math.round(s.funScore)}
                </span>
                {delayText(s.route.trafficDelayS)}
              </div>
              {s.rank === 1 && <span className="route-best">Best for your style</span>}
              <div className="route-more">
                <div className="route-stats">
                  <span>
                    <span className="stat-value">{formatMiles(s.route.lengthM)}</span>
                    <span className="subtle">distance</span>
                  </span>
                  <span>
                    <span className="stat-value">{fuelBandText(vehicle, s.fuel)}</span>
                    <span className="subtle">{costBandText(vehicle, s.fuel.costUsd)}</span>
                  </span>
                </div>
                <Meter label="Fun" value={s.funScore} kind="fun" />
                <Meter label="Efficiency" value={s.efficiencyScore} kind="eco" />
                {validControls(s.route) !== undefined && (
                  <div className="route-controls subtle">
                    {summarizeRouteControls(validControls(s.route)!)}
                    {unknownControlSpans(s.route).length > 0 && ' · part of route not loaded'}
                  </div>
                )}
                <ul className="route-reasons">
                  {s.reasons.slice(0, 4).map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Meter({ label, value, kind }: { label: string; value: number; kind: 'fun' | 'eco' }) {
  const v = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div className="meter-row">
      <span className="meter-label">{label}</span>
      <span
        className={`meter ${kind}`}
        role="meter"
        aria-label={`${label} score`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={v}
      >
        <span className="meter-fill" style={{ width: `${v}%` }} />
      </span>
      <span className="meter-value">{v}</span>
    </div>
  );
}
