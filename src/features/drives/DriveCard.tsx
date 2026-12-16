/** One discovered drive with its car-specific fit (WORKSTREAM D). */
import { memo, useState, type ReactNode } from 'react';
import { costBandText, fuelAmountBandText } from '../../engine/drives/fuelBandText';
import { vehicleConfidence } from '../../engine/vehicleData/confidence';
import { isElectricVehicle } from '../plan/planFormat';
import { formatDuration, formatMiles, metersToFeet } from '../../shared/units';
import { SCENIC_KIND_LABEL } from '../../shared/roadTiles';
import type { NearbyScenicStop } from '../../engine/drives/roadTiles';
import type { CoachTip, DriveFit, LatLng, SpiritedDrive, VehicleProfile } from '../../shared/types';
import { conditionsAdverse } from '../../engine/drives/safety/conditionTips';
import { DriveRiskSection, RiskBadge } from './conditions/DriveRisk';
import type { DriveRiskView } from './conditions/useDriveRisks';
import { OpenInMaps } from '../map/OpenInMaps';
import { characterChips, fitBadgeClass, HIGHLIGHT_LABEL, remoteStartLabel } from './driveFormat';
import { MyDriveActions } from './saved/MyDriveActions';

const IMPACT_BADGE: Record<'high' | 'medium' | 'low', string> = { high: 'fun', medium: 'info', low: 'ok' };

export interface DriveCardProps {
  drive: SpiritedDrive;
  fit?: DriveFit;
  rank: number;
  vehicle: VehicleProfile;
  origin?: LatLng;
  selected: boolean;
  planning: boolean;
  planDisabled: boolean;
  /** Called with this card's drive id: a stable handler lets the memoized card skip other cards' renders. */
  onShowOnMap: (driveId: string) => void;
  onPlan: (drive: SpiritedDrive) => void;
  /** Risk timeline for this drive (spirited-drive safety scoring); absent while conditions load or are stale. */
  risk?: DriveRiskView;
  now?: number;
  timeZone?: string;
  /** Tips adapted to today's conditions (defaults to fit.tips). */
  tips?: CoachTip[];
  /**
   * The selected drive's full conditions panel, shown in a collapsed "Conditions & best time to go" section. It is
   * only mounted once the section is opened.
   */
  conditions?: ReactNode;
  /** Scenic stops (viewpoints, waterfalls, parks, picnic spots) near this drive from road tiles. */
  scenicStops?: NearbyScenicStop[];
  /** Percentage (0–100) of this drive's roads the user has already driven; omitted or 0 hides the note. */
  drivenOverlapPct?: number;
}

/** "1.63-2.45 gal": the number stays whole and the unit is set smaller, so a narrow column wraps only the unit. */
function ValueWithUnit({ text }: { text: string }) {
  const m = /^(.*\S)\s+([A-Za-z]+)$/.exec(text);
  if (!m) return <>{text}</>;
  return (
    <>
      <span className="sd-kpi-num">{m[1]}</span> <span className="sd-kpi-unit">{m[2]}</span>
    </>
  );
}

export const DriveCard = memo(function DriveCard({
  drive,
  fit,
  rank,
  vehicle,
  origin,
  selected,
  planning,
  planDisabled,
  onShowOnMap,
  onPlan,
  risk,
  now,
  timeZone,
  tips: adaptedTips,
  conditions,
  scenicStops,
  drivenOverlapPct,
}: DriveCardProps) {
  const c = drive.character;
  const chips = characterChips(c);
  const car = `${vehicle.selection.make} ${vehicle.selection.model}`;
  const titleId = `sd-drive-${drive.id}`;
  const startNote = remoteStartLabel(drive, origin);
  const conf = vehicleConfidence(vehicle);
  const riskNow = risk?.timeline[0];
  const tips = adaptedTips ?? fit?.tips ?? [];
  const forConditions = Boolean(riskNow && conditionsAdverse(riskNow));
  const [conditionsOpen, setConditionsOpen] = useState(false);
  // The panel unmounts when another drive is selected and comes back closed: forget it was open.
  if (!conditions && conditionsOpen) setConditionsOpen(false);

  return (
    <article
      className={`card sd-card stack ${selected ? 'is-selected' : ''}`}
      aria-labelledby={titleId}
      aria-current={selected ? 'true' : undefined}
      data-drive-id={drive.id}
    >
      <div className="row between wrap gap-sm">
        <h3 id={titleId} className="sd-card-title">
          <span className="sd-rank" aria-hidden>
            {rank}
          </span>
          <span className="sr-only">Rank {rank}: </span>
          {drive.name}
        </h3>
        <span className="row gap-xs wrap">
          {fit && <span className={`badge ${fitBadgeClass(fit.fitScore)}`}>{Math.round(fit.fitScore)} fit</span>}
          {riskNow && <RiskBadge risk={riskNow} />}
          <span className="chip">{drive.shape === 'loop' ? 'Loop' : 'Out and back'}</span>
        </span>
      </div>

      {startNote && <p className="subtle sd-start-note">{startNote}</p>}

      {drivenOverlapPct !== undefined && drivenOverlapPct > 0 && (
        <p className="subtle sd-driven-note">{drivenOverlapPct}% roads you&apos;ve driven</p>
      )}

      {fit && <p className="sd-verdict">{fit.verdict}</p>}

      {fit?.taste && (
        <p className={`sd-taste ${fit.taste.points < 0 ? 'down' : ''}`}>
          <strong>Your taste {fit.taste.points >= 0 ? '+' : '−'}{Math.abs(Math.round(fit.taste.points))}:</strong> {fit.taste.text}
        </p>
      )}

      {risk && now !== undefined && <DriveRiskSection view={risk} now={now} timeZone={timeZone} />}

      {conditions && (
        <details className="sd-cond" onToggle={(e) => setConditionsOpen(e.currentTarget.open)}>
          <summary>Conditions &amp; best time to go</summary>
          <div className="sd-cond-body">{conditionsOpen ? conditions : null}</div>
        </details>
      )}

      <dl className="sd-kpis">
        <div className="kpi">
          <dt className="kpi-label">Distance</dt>
          <dd className="kpi-value">{formatMiles(drive.route.lengthM)}</dd>
        </div>
        {fit && (
          <>
            <div className="kpi">
              <dt className="kpi-label">Drive time</dt>
              <dd className="kpi-value">{formatDuration(fit.timeS)}</dd>
            </div>
            <div className="kpi">
              <dt className="kpi-label">Est. fuel</dt>
              <dd className="kpi-value">
                <ValueWithUnit text={fuelAmountBandText(isElectricVehicle(vehicle), fit.fuel, conf)} />
              </dd>
              <dd className="kpi-sub">{costBandText(fit.fuel.costUsd, conf)}</dd>
            </div>
          </>
        )}
        {c.elevationKnown && (
          <div className="kpi">
            <dt className="kpi-label">Climbing</dt>
            <dd className="kpi-value">{Math.round(metersToFeet(c.elevationGainM)).toLocaleString('en-US')} ft</dd>
          </div>
        )}
      </dl>

      {chips.length > 0 && (
        <ul className="sd-chips" aria-label="Road character">
          {chips.map((ch) => (
            <li key={ch.id} className="chip">
              {ch.label}
            </li>
          ))}
        </ul>
      )}

      {drive.highlights.length > 0 && (
        <div className="stack gap-xs">
          <h4 className="eyebrow">Highlights</h4>
          <ul className="sd-list">
            {drive.highlights.map((h, i) => (
              <li key={i}>
                <strong>{HIGHLIGHT_LABEL[h.kind]}:</strong> {h.description}
              </li>
            ))}
          </ul>
        </div>
      )}

      {scenicStops && scenicStops.length > 0 && (
        <div className="stack gap-xs">
          <h4 className="eyebrow">Scenic stops nearby</h4>
          <ul className="sd-scenic" aria-label="Scenic stops nearby">
            {scenicStops.map((s, i) => {
              const kindLabel = SCENIC_KIND_LABEL[s.kind];
              return (
                <li key={`${s.kind}-${s.lat.toFixed(4)}-${s.lng.toFixed(4)}-${i}`} className="sd-scenic-item">
                  <span className="badge eco">{kindLabel}</span>
                  <span>{s.name || `at mile ${(s.atDistanceM / 1609.344).toFixed(1)}`}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {fit && fit.reasons.length > 0 && (
        <div className="stack gap-xs">
          <h4 className="eyebrow">Why it suits your {car}</h4>
          <ul className="sd-list">
            {fit.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      )}

      {fit && fit.cautions.length > 0 && (
        <div className="alert warn" role="note">
          <ul className="sd-list">
            {fit.cautions.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {fit && tips.length > 0 && (
        <details className="sd-tips">
          <summary>
            How to drive it in your {car}
            {forConditions ? " in today's conditions" : ''} ({tips.length})
          </summary>
          <ul className="sd-tip-list">
            {tips.map((t) => (
              <li key={t.id} className="sd-tip">
                <div className="row between wrap gap-sm">
                  <strong>{t.title}</strong>
                  <span className={`badge ${IMPACT_BADGE[t.impact]}`}>{t.impact}</span>
                </div>
                <p>{t.body}</p>
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="row gap-sm wrap">
        <button type="button" className="btn" aria-pressed={selected} onClick={() => onShowOnMap(drive.id)} aria-label={`Show ${drive.name} on map`}>
          Show on map
        </button>
        <button type="button" className="btn primary" onClick={() => onPlan(drive)} disabled={planDisabled} aria-label={`Plan this drive: ${drive.name}`}>
          {planning ? (
            <>
              <span className="spinner" aria-hidden /> Planning…
            </>
          ) : (
            'Plan this drive'
          )}
        </button>
        <MyDriveActions drive={drive} />
      </div>
      <OpenInMaps route={drive.route} name={drive.name} size="sm" autoCheck={false} />
    </article>
  );
});
