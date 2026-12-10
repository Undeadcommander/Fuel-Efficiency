/** One discovered drive with its car-specific fit (WORKSTREAM D). */
import { costBandText, fuelAmountBandText } from '../../engine/drives/fuelBandText';
import { vehicleConfidence } from '../../engine/vehicleData/confidence';
import { isElectricVehicle } from '../plan/planFormat';
import { formatDuration, formatMiles, metersToFeet } from '../../shared/units';
import type { DriveFit, LatLng, SpiritedDrive, VehicleProfile } from '../../shared/types';
import { OpenInMaps } from '../map/OpenInMaps';
import { characterChips, fitBadgeClass, HIGHLIGHT_LABEL, remoteStartLabel } from './driveFormat';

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
  onShowOnMap: () => void;
  onPlan: () => void;
}

export function DriveCard({ drive, fit, rank, vehicle, origin, selected, planning, planDisabled, onShowOnMap, onPlan }: DriveCardProps) {
  const c = drive.character;
  const chips = characterChips(c);
  const car = `${vehicle.selection.make} ${vehicle.selection.model}`;
  const titleId = `sd-drive-${drive.id}`;
  const startNote = remoteStartLabel(drive, origin);
  const conf = vehicleConfidence(vehicle);

  return (
    <article className={`card sd-card stack ${selected ? 'is-selected' : ''}`} aria-labelledby={titleId} aria-current={selected ? 'true' : undefined}>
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
          <span className="chip">{drive.shape === 'loop' ? 'Loop' : 'Out and back'}</span>
        </span>
      </div>

      {startNote && <p className="subtle sd-start-note">{startNote}</p>}

      {fit && <p className="sd-verdict">{fit.verdict}</p>}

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
              <dd className="kpi-value">{fuelAmountBandText(isElectricVehicle(vehicle), fit.fuel, conf)}</dd>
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

      {fit && fit.tips.length > 0 && (
        <details className="sd-tips">
          <summary>
            How to drive it in your {car} ({fit.tips.length})
          </summary>
          <ul className="sd-tip-list">
            {fit.tips.map((t) => (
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
        <button type="button" className="btn" aria-pressed={selected} onClick={onShowOnMap} aria-label={`Show ${drive.name} on map`}>
          Show on map
        </button>
        <button type="button" className="btn primary" onClick={onPlan} disabled={planDisabled} aria-label={`Plan this drive: ${drive.name}`}>
          {planning ? (
            <>
              <span className="spinner" aria-hidden /> Planning…
            </>
          ) : (
            'Plan this drive'
          )}
        </button>
      </div>
      <OpenInMaps route={drive.route} name={drive.name} size="sm" autoCheck={false} />
    </article>
  );
}
