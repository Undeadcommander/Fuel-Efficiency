/**
 * Conditions & risk for the selected drive: is now OK, the safest windows, a 48 h hourly strip (pick an hour to see
 * its breakdown), the last 24 h of weather, NWS alerts, forecast agreement and where the data came from.
 */
import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react';
import { BAND_LABEL, localDay, VERDICT_TEXT, type DriveRisk } from '../../../engine/drives/safety/risk';
import { HOUR_MS, MODEL_LABEL, type WeatherAlert, type WeatherData } from '../../../engine/drives/safety/weather';
import { NWS_MODEL } from '../../../engine/drives/safety/nwsForecast';
import { formatRainIn, formatSnowIn, formatTempF } from '../../../shared/units';
import type { DriveConditionsResponse, SpiritedDrive } from '../../../shared/types';
import { RiskBreakdown } from './DriveRisk';
import { capitalize, formatAge, formatHour, formatWeekday, formatWhen, formatWindow, VERDICT_ALERT } from './conditionsFormat';
import type { SourceState } from './conditionsStore';
import type { DriveRiskView } from './useDriveRisks';
import type { AlertsResult } from './weatherApi';

const AXIS_HOURS = new Set(['12 AM', '6 AM', '12 PM', '6 PM']);

export interface ConditionsPanelProps {
  drive?: SpiritedDrive;
  view?: DriveRiskView;
  now: number;
  timeZone?: string;
  weather: SourceState<WeatherData>;
  alerts: SourceState<AlertsResult>;
  traffic: SourceState<DriveConditionsResponse>;
  onRefresh: () => void;
}

/** The last 24 h at the first (area center) location: rain, snow and the low. */
function pastDay(data: WeatherData | undefined, now: number) {
  const loc = data?.locations[0];
  if (!loc) return undefined;
  const hours = loc.hours.filter((h) => h.t + HOUR_MS <= now && h.t >= now - 24 * HOUR_MS);
  // The stand-in forecast starts only a few hours back: half a day without rain is not a dry day.
  if (hours.length < 20) return undefined;
  const rain = hours.reduce((s, h) => s + (h.precipMm ?? 0), 0);
  const snow = hours.reduce((s, h) => s + (h.snowCm ?? 0), 0);
  const temps = hours.map((h) => h.tempC).filter((x): x is number => x !== undefined);
  return { rain, snow, low: temps.length ? Math.min(...temps) : undefined, high: temps.length ? Math.max(...temps) : undefined };
}

function confidenceText(r: DriveRisk | undefined, models: string[]): string | undefined {
  if (!models.length) return undefined;
  if (models.includes(NWS_MODEL))
    return 'Our usual weather source didn’t answer, so this is the National Weather Service forecast on its own. It may miss rain from earlier today.';
  const names = models.map((m) => MODEL_LABEL[m] ?? m).join(', ');
  if (models.length < 2) return `Forecast from one model (${names}): nothing to compare it with.`;
  if (!r) return undefined;
  if (r.confidence === 'high') return `The forecast models agree (${names}).`;
  if (r.confidence === 'medium') return `The forecast models mostly agree (${names}).`;
  return `The forecast models disagree for this drive (${names}): check again closer to the time.`;
}

/** The score and what it means, or what it leaves out. */
const scoreNote = (r: DriveRisk) => (r.verdict === 'unknown' ? `without ${r.missing.join(' and ')}` : `(${BAND_LABEL[r.band]})`);

function uniqueAlerts(alerts: AlertsResult | undefined): WeatherAlert[] {
  const seen = new Set<string>();
  return (alerts?.byPoint.flat() ?? []).filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
}

export function ConditionsPanel({ drive, view, now, timeZone, weather, alerts, traffic, onRefresh }: ConditionsPanelProps) {
  const uid = useId();
  // The picked start time (ms). Kept across clock ticks and data refreshes while that hour is still on the strip.
  const [pickedT, setPickedT] = useState<number>();
  useEffect(() => setPickedT(undefined), [drive?.id]);

  const loading = weather.status === 'loading' || traffic.status === 'loading';
  const timeline = view?.timeline ?? [];
  const nowRisk = timeline[0];
  const failed = nowRisk?.missing.filter((m) => !view?.loading?.includes(m)) ?? [];
  const picked = pickedT === undefined ? -1 : timeline.findIndex((r) => r.startT === pickedT);
  const pickedRisk = picked >= 0 ? timeline[picked] : undefined;
  const past = useMemo(() => pastDay(weather.data, now), [weather.data, now]);
  const activeAlerts = useMemo(() => uniqueAlerts(alerts.data), [alerts.data]);
  const best = view?.best;
  const updatedAt = Math.min(weather.at ?? Infinity, traffic.at ?? Infinity);
  const conf = confidenceText(nowRisk, weather.data?.models ?? []);

  return (
    <section className="stack sd-conditions" aria-label="Conditions and risk" aria-busy={loading}>
      <div className="row between wrap gap-sm">
          <span className="muted">{Number.isFinite(updatedAt) ? `Updated ${formatAge(updatedAt, now)}` : 'Not checked yet'}</span>
          <button type="button" className="btn sm" onClick={onRefresh} disabled={loading}>
            {loading ? (
              <>
                <span className="spinner" aria-hidden /> Checking…
              </>
            ) : (
              'Refresh'
            )}
          </button>
      </div>

      {!nowRisk && loading && (
        <p className="alert info sd-loading" role="status">
          <span className="spinner" aria-hidden /> Checking weather and traffic…
        </p>
      )}

      {nowRisk && (
        <div className={`alert ${VERDICT_ALERT[nowRisk.verdict]} sd-now`} role="status">
          <p className="sd-now-line">
            <strong>Right now: {VERDICT_TEXT[nowRisk.verdict]}</strong> · Risk {nowRisk.score} {scoreNote(nowRisk)}
          </p>
          {nowRisk.overrides.length > 0 && (
            <ul className="sd-list">
              {nowRisk.overrides.map((o) => (
                <li key={o.key}>{o.text}</li>
              ))}
            </ul>
          )}
          {nowRisk.verdict === 'unknown' && (
            <p className="sd-helper">
              {failed.length > 0
                ? `${capitalize(failed.join(' and '))} couldn't be loaded: check conditions yourself before you go.`
                : `Still checking the ${nowRisk.missing.join(' and ')}…`}
            </p>
          )}
        </div>
      )}

      {best && (best.today || best.next48h || best.leastRisky) && (
        <ul className="sd-list sd-best">
          {best.today && (
            <li>
              <strong>Safest today:</strong> leave {formatWindow(best.today, now, timeZone)} (risk {best.today.score}, {BAND_LABEL[best.today.band].toLowerCase()})
            </li>
          )}
          {best.next48h && (!best.today || best.next48h.from !== best.today.from) && (
            <li>
              <strong>Safest in the next 2 days:</strong> leave {formatWindow(best.next48h, now, timeZone)} (risk {best.next48h.score},{' '}
              {BAND_LABEL[best.next48h.band].toLowerCase()})
            </li>
          )}
          {!best.today && best.next48h && <li className="subtle">No low-risk time left today.</li>}
          {best.leastRisky && (
            <li>
              <strong>No low-risk time in the next 48 hours.</strong> Least risky: {formatWhen(best.leastRisky.startT, now, timeZone)} (risk{' '}
              {best.leastRisky.score}).
            </li>
          )}
        </ul>
      )}

      {timeline.length > 1 && (
        <div className="stack gap-xs">
          <h3 id={`${uid}-strip`}>Risk by start time, next 48 h{nowRisk?.missing.includes('weather') && !loading ? ' (without weather)' : ''}</h3>
          <div className="sd-strip" role="group" aria-labelledby={`${uid}-strip`}>
            {timeline.map((r, i) => {
              const newDay = i > 0 && localDay(r.startT, timeZone) !== localDay(timeline[i - 1].startT, timeZone);
              const label = `${i === 0 ? 'Now' : formatWhen(r.startT, now, timeZone)}: risk ${r.score}, ${BAND_LABEL[r.band]}${r.overrides.length ? ', severe hazard' : ''}`;
              return (
                <button
                  key={r.startT}
                  type="button"
                  className={`sd-strip-cell sd-band--${r.band} ${newDay ? 'is-newday' : ''} ${picked === i ? 'is-picked' : ''} ${r.overrides.length ? 'has-override' : ''}`}
                  aria-label={label}
                  aria-pressed={picked === i}
                  title={label}
                  style={{ '--risk': r.score / 100 } as CSSProperties}
                  onClick={() => setPickedT(picked === i ? undefined : r.startT)}
                >
                  {/* The hour and the score show where the strip is swiped (see conditions.css); elsewhere the axis has the hours. */}
                  <span className={`sd-strip-hour ${newDay ? 'is-day' : ''}`}>
                    {i === 0 ? 'Now' : newDay ? formatWeekday(r.startT, timeZone) : formatHour(r.startT, timeZone)}
                  </span>
                  <span className="sd-strip-bar" />
                  <span className="sd-strip-score">{r.score}</span>
                </button>
              );
            })}
          </div>
          <div className="sd-strip-axis subtle" aria-hidden="true">
            {timeline
              .map((r, i) => ({ r, i }))
              // The last few hours have no room for a label before the edge.
              .filter(({ r, i }) => i === 0 || (i > 2 && i <= timeline.length - 5 && AXIS_HOURS.has(formatHour(r.startT, timeZone))))
              .map(({ r, i }) => (
                <span
                  key={r.startT}
                  style={{ left: `${(i / timeline.length) * 100}%` }}
                  // Minor ticks (6 AM / 6 PM, or one crowding "Now" or the edge) drop out when the strip is narrow.
                  className={i > 0 && (i < 6 || i > timeline.length - 8 || /^6 /.test(formatHour(r.startT, timeZone))) ? 'is-minor' : undefined}
                >
                  {i === 0 ? 'Now' : formatHour(r.startT, timeZone) === '12 AM' ? formatWeekday(r.startT, timeZone) : formatHour(r.startT, timeZone)}
                </span>
              ))}
          </div>
          <ul className="sd-strip-legend subtle" aria-hidden="true">
            {(['low', 'moderate', 'elevated', 'high'] as const).map((b) => (
              <li key={b}>
                <span className={`sd-strip-swatch sd-band--${b}`} />
                {BAND_LABEL[b]}
              </li>
            ))}
          </ul>
          {!pickedRisk && nowRisk && (
            <details className="sd-tips">
              <summary>Why risk {nowRisk.score} right now?</summary>
              <RiskBreakdown risk={nowRisk} />
            </details>
          )}
          {pickedRisk && (
            <div className="sd-picked stack gap-xs" aria-live="polite">
              <p>
                <strong>Leaving {formatWhen(pickedRisk.startT, now, timeZone)}:</strong> {VERDICT_TEXT[pickedRisk.verdict]} · risk {pickedRisk.score} {scoreNote(pickedRisk)}
              </p>
              <RiskBreakdown risk={pickedRisk} />
            </div>
          )}
        </div>
      )}

      {(past || conf) && (
        <ul className="sd-list subtle">
          {past && (
            <li>
              Last 24 h: {past.rain >= 0.25 ? `${formatRainIn(past.rain)} of rain` : 'dry'}
              {past.snow >= 0.5 ? `, ${formatSnowIn(past.snow)} of snow` : ''}
              {past.low !== undefined && past.high !== undefined ? `, ${formatTempF(past.low)} to ${formatTempF(past.high)}` : ''}.
            </li>
          )}
          {conf && <li>{conf}</li>}
        </ul>
      )}

      {activeAlerts.length > 0 && (
        <div className="stack gap-xs">
          <h3>Weather alerts</h3>
          <ul className="sd-list">
            {activeAlerts.map((a) => (
              <li key={a.id}>
                <strong>{a.event}</strong>
                {a.onset > now ? ` from ${formatWhen(a.onset, now, timeZone)}` : ''}
                {a.ends ? ` until ${formatWhen(a.ends, now, timeZone)}` : ''}
                {a.headline && a.headline !== a.event ? <span className="subtle"> · {a.headline}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      )}

      {weather.status === 'error' && (
        <div className="alert danger sd-error" role="alert">
          <span className="sd-grow">{weather.error ?? "Couldn't load the weather."} Scores leave weather out until it loads.</span>
          <button type="button" className="btn sm" onClick={onRefresh}>
            Retry
          </button>
        </div>
      )}
      {traffic.status === 'error' && (
        <div className="alert danger sd-error" role="alert">
          <span className="sd-grow">
            {traffic.data
              ? "Couldn't check live traffic on the drives. Scores use reported incidents and typical traffic until it loads."
              : `${traffic.error ?? "Couldn't load traffic."} Scores leave traffic out until it loads.`}
          </span>
          <button type="button" className="btn sm" onClick={onRefresh}>
            Retry
          </button>
        </div>
      )}
      {alerts.status === 'error' && <p className="subtle sd-helper">{alerts.error ?? "Couldn't load weather alerts."}</p>}
      {traffic.data?.warnings.map((w, i) => (
        <p key={i} className="subtle sd-helper">
          {w}
        </p>
      ))}

      <p className="subtle sd-fineprint">
        {traffic.data?.trafficSource === 'tomtom-live'
          ? 'Traffic: live TomTom incidents and flow now, typical time-of-day traffic later. '
          : traffic.data
            ? 'Traffic: typical time-of-day traffic (simulated, no live data). '
            : ''}
        Weather:{' '}
        {weather.data?.models.includes(NWS_MODEL) ? null : (
          <>
            <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">
              Open-Meteo
            </a>{' '}
            (CC BY 4.0) and{' '}
          </>
        )}
        the National Weather Service. A guide, not a guarantee: always drive to the conditions you see.
      </p>
    </section>
  );
}
