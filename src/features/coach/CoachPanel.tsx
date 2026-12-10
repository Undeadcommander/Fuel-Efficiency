/**
 * WORKSTREAM A: the personalized coaching report for the chosen car and
 * driving style (buildCoachReport), plus what each level costs for this car.
 */
import { useId, useMemo, useState } from 'react';
import { buildCoachReport, compareLevels, CRUISE_BAND_LIMIT_MPH, estimateStyle } from '../../engine/coach';
import { approxSeconds, bandText, ratingWord, vehicleConfidence } from '../../engine/vehicleData/confidence';
import { HYDROGEN_USD_PER_KG } from '../../engine/vehicleData/fuels';
import type { CoachCategory, CoachTip } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { type ChartMetric, LevelChart } from './LevelChart';
import './CoachPanel.css';

const CATEGORY_LABEL: Record<CoachCategory, string> = {
  acceleration: 'Accelerating',
  cruising: 'Cruising',
  coasting: 'Coasting',
  braking: 'Braking',
  shifting: 'Shifting',
  hills: 'Hills',
  traffic: 'Traffic',
  hybrid: 'Hybrid system',
  ev: 'Electric driving',
  climate: 'Climate',
  maintenance: 'Upkeep',
  fun: 'Fun (and legal)',
};

const IMPACT: Record<CoachTip['impact'], { label: string; className: string }> = {
  high: { label: 'High impact', className: 'ok' },
  medium: { label: 'Medium impact', className: 'info' },
  low: { label: 'Small win', className: '' },
};

export function CoachPanel() {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  const prices = useAppStore((s) => s.prices);
  const setExhilaration = useAppStore((s) => s.setExhilaration);
  const setStep = useAppStore((s) => s.setStep);
  const [metric, setMetric] = useState<ChartMetric>('mpg');
  const metricId = useId();

  // The level comparison doesn't depend on the style: compute it once per car/prices and reuse it in the report.
  const rows = useMemo(() => (vehicle ? compareLevels(vehicle, prices) : undefined), [vehicle, prices]);
  const report = useMemo(() => (vehicle && rows ? buildCoachReport(vehicle, style, prices, rows) : undefined), [vehicle, style, prices, rows]);
  // The same estimate the acceleration guide and trade-off text use, at the exact slider value (not the nearest preset).
  const zeroTo45S = useMemo(() => (vehicle ? estimateStyle(vehicle, style.exhilaration, prices).zeroTo45S : undefined), [vehicle, style.exhilaration, prices]);
  const groups = useMemo(() => {
    if (!report) return [];
    const map = new Map<CoachCategory, CoachTip[]>();
    for (const t of report.tips) map.set(t.category, [...(map.get(t.category) ?? []), t]);
    return [...map.entries()];
  }, [report]);

  if (!vehicle || !report || !rows) {
    return (
      <section className="card cp-empty" aria-label="Coaching">
        <h2>Your personal coaching</h2>
        <p className="muted">Pick your car first; the coaching is built around its weight, aerodynamics and powertrain.</p>
        <div>
          <button type="button" className="btn primary" onClick={() => setStep('vehicle')}>
            Choose a car
          </button>
        </div>
      </section>
    );
  }

  const unit = rows[0].ratingUnit;
  const conf = vehicleConfidence(vehicle);
  const zeroTo45 = zeroTo45S ?? rows[0].zeroTo45S;

  return (
    <section className="card cp" aria-labelledby="cp-headline">
      <div className="stack gap-sm">
        <span className="eyebrow">Your coaching · {vehicle.selection.year} {vehicle.selection.make} {vehicle.selection.model}</span>
        <h2 id="cp-headline" className="cp-headline">
          {report.headline}
        </h2>
        {report.confidenceLabel && (
          <p className="subtle cp-confidence">
            {report.confidenceLabel}
            {report.tier !== undefined && report.tier <= 1 ? '. Numbers are estimates; ranges show the likely spread.' : ''}
          </p>
        )}
        <p className="cp-overview">{report.overview}</p>
      </div>

      <div className="cp-kpis">
        <div className="kpi">
          <span className="kpi-label">Expected city</span>
          <span className="kpi-value">{bandText(report.expectedMpg.city, conf)}</span>
          <span className="kpi-sub">
            {unit} · {ratingWord(vehicle)} {vehicle.ratedCityMpg}
          </span>
        </div>
        <div className="kpi">
          <span className="kpi-label">Expected highway</span>
          <span className="kpi-value">{bandText(report.expectedMpg.highway, conf)}</span>
          <span className="kpi-sub">
            {unit} · {ratingWord(vehicle)} {vehicle.ratedHighwayMpg}
          </span>
        </div>
        <div className="kpi">
          <span className="kpi-label">Highway cruise</span>
          <span className="kpi-value">
            {report.targetCruiseMph.min}-{report.targetCruiseMph.max}
          </span>
          <span className="kpi-sub">mph on {CRUISE_BAND_LIMIT_MPH} mph roads</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">0-45 mph</span>
          <span className="kpi-value">{conf.numbers === 'exact' ? zeroTo45.toFixed(1) : approxSeconds(zeroTo45, conf)} s</span>
          <span className="kpi-sub">at this level</span>
        </div>
      </div>

      <div className="grid-2 cp-guides">
        <div className="panel stack gap-sm">
          <h3>How to accelerate</h3>
          <p>{report.accelerationGuide}</p>
        </div>
        <div className="panel stack gap-sm">
          <h3>What you trade</h3>
          <p>{report.tradeoff}</p>
        </div>
      </div>

      <div className="cp-chart stack gap-sm">
        <div className="row between wrap gap-sm">
          <h3>What extra fun costs in this car</h3>
          <div className="cp-segmented" role="group" aria-labelledby={metricId}>
            <span id={metricId} className="sr-only">
              Chart metric
            </span>
            <button type="button" aria-pressed={metric === 'mpg'} className={metric === 'mpg' ? 'active' : ''} onClick={() => setMetric('mpg')}>
              {unit}
            </button>
            <button type="button" aria-pressed={metric === 'cost'} className={metric === 'cost' ? 'active' : ''} onClick={() => setMetric('cost')}>
              Cost / 100 mi
            </button>
          </div>
        </div>
        <LevelChart rows={rows} metric={metric} selectedId={report.style.levelId} onSelect={(r) => setExhilaration(r.exhilaration)} />
        <p className="subtle">
          Estimates for a mix of 55% city and 45% highway driving at {formatPrice(vehicle.fuel.kind, prices)}. Select a column to switch levels.
        </p>
      </div>

      <div className="stack">
        <h3>Tips for your {vehicle.selection.model}</h3>
        {groups.map(([category, tips]) => (
          <div key={category} className="cp-group">
            <h4 className="eyebrow cp-group-title">{CATEGORY_LABEL[category]}</h4>
            <ul className="cp-tips">
              {tips.map((t) => (
                <li key={t.id} className={`cp-tip cp-tip-${t.category}`}>
                  <div className="row between wrap gap-sm">
                    <strong className="cp-tip-title">{t.title}</strong>
                    <span className="row gap-xs wrap">
                      <span className={`badge ${IMPACT[t.impact].className}`}>{IMPACT[t.impact].label}</span>
                      {t.estSavingsPct ? (
                        <span className="chip" title="Approximate saving vs. a typical driver">
                          ~{t.estSavingsPct >= 10 ? Math.round(t.estSavingsPct) : t.estSavingsPct}% saving
                        </span>
                      ) : null}
                    </span>
                  </div>
                  <p className="cp-tip-body">{t.body}</p>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

function formatPrice(kind: string, prices: { gasUsdPerGal: number; dieselUsdPerGal: number; electricityUsdPerKwh: number }): string {
  if (kind === 'electricity') return `$${prices.electricityUsdPerKwh.toFixed(2)}/kWh`;
  if (kind === 'diesel') return `$${prices.dieselUsdPerGal.toFixed(2)}/gal diesel`;
  if (kind === 'hydrogen') return `about $${HYDROGEN_USD_PER_KG}/kg hydrogen`;
  return `$${prices.gasUsdPerGal.toFixed(2)}/gal`;
}
