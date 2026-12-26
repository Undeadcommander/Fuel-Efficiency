/**
 * One drive in the Go for a drive list (WORKSTREAM D). Closed, it is a row: number (as on the map), name, length and time,
 * and whether now is a good moment. Picked, it opens in place: why it suits the car, the best time to go, the numbers,
 * Plan and Save, then details. On a phone it opens as a page of its own (`as`).
 */
import { memo, useState, type ReactNode } from 'react';
import { costBandText, fuelAmountBandText } from '../../engine/drives/fuelBandText';
import { conditionsAdverse } from '../../engine/drives/safety/conditionTips';
import type { NearbyScenicStop } from '../../engine/drives/roadTiles';
import { vehicleConfidence } from '../../engine/vehicleData/confidence';
import { SCENIC_KIND_LABEL } from '../../shared/roadTiles';
import type { CoachTip, DriveFit, LatLng, SpiritedDrive, VehicleProfile } from '../../shared/types';
import { formatDuration, formatMiles, metersToFeet } from '../../shared/units';
import { FOLD_MS, Unfold } from '../../shell/Unfold';
import { useExit } from '../../shell/useExit';
import { OpenInMaps } from '../map/OpenInMaps';
import { isElectricVehicle } from '../plan/planFormat';
import { BestTime, NowBadge } from './conditions/DriveRisk';
import type { DriveRiskView } from './conditions/useDriveRisks';
import { characterChips, HIGHLIGHT_LABEL, shapeAndStart } from './driveFormat';
import { DroveItButton, SaveButton } from './saved/MyDriveActions';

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
  onSelect: (driveId: string) => void;
  onPlan: (drive: SpiritedDrive) => void;
  /** On a phone: only the `row` in the list, or the opened drive as a `page` with its heights (`strip`). */
  as?: 'row' | 'page';
  strip?: ReactNode;
  /** Risk timeline for this drive (spirited-drive safety scoring); absent while conditions load or are stale. */
  risk?: DriveRiskView;
  now?: number;
  timeZone?: string;
  /** Tips adapted to today's conditions (defaults to fit.tips). */
  tips?: CoachTip[];
  /** The conditions panel; only the picked drive gets one. */
  conditions?: ReactNode;
  /** Scenic stops (viewpoints, waterfalls, parks, picnic spots) near this drive from road tiles. */
  scenicStops?: NearbyScenicStop[];
  /** Percentage (0–100) of this drive's roads the user has already driven; omitted or 0 hides the note. */
  drivenOverlapPct?: number;
}

/** A closed section inside the open drive. Its content is there only while open (and while it folds away). */
export function More({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { shown } = useExit(open || undefined, FOLD_MS);
  return (
    <details className="dr-more" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      {shown && <div className="stack dr-more-body">{children}</div>}
    </details>
  );
}

export const DriveCard = memo(function DriveCard(p: DriveCardProps) {
  const { drive, fit, rank, selected } = p;
  const titleId = `sd-drive-${drive.id}`;
  const bodyId = `${titleId}-body`;
  const riskNow = p.risk?.timeline[0];
  const meta = `${formatMiles(drive.route.lengthM)}${fit ? `, ${formatDuration(fit.timeS)}` : ''}`;
  const open = selected && p.as !== 'row';
  if (p.as === 'page')
    return (
      <article className="ws-pad stack dr-page" aria-labelledby={titleId} data-drive-id={drive.id}>
        <h1 className="ws-title" id={titleId} tabIndex={-1} data-peek>
          {drive.name}
        </h1>
        <p className="dr-page-meta">
          {meta}
          {riskNow && <NowBadge risk={riskNow} loading={p.risk?.loading} />}
        </p>
        <OpenDrive {...p} />
      </article>
    );
  return (
    <article className="dr" aria-labelledby={titleId} aria-current={selected ? 'true' : undefined} data-drive-id={drive.id}>
      <h2 className="dr-head">
        <button type="button" className="dr-row" aria-expanded={p.as === 'row' ? undefined : selected} aria-controls={open ? bodyId : undefined} onClick={() => p.onSelect(drive.id)}>
          <span className="dr-num" aria-hidden>
            {rank}
          </span>
          <span className="dr-row-text">
            <span className="dr-name" id={titleId}>
              {drive.name}
            </span>
            <span className="dr-meta">{meta}</span>
          </span>
          {riskNow && <NowBadge risk={riskNow} loading={p.risk?.loading} />}
        </button>
      </h2>
      <Unfold open={open}>
        <div className="dr-body stack" id={bodyId}>
          <OpenDrive {...p} />
        </div>
      </Unfold>
    </article>
  );
});

function OpenDrive({
  drive,
  fit,
  vehicle,
  origin,
  planning,
  planDisabled,
  onPlan,
  strip,
  risk,
  now,
  timeZone,
  tips: adaptedTips,
  conditions,
  scenicStops,
  drivenOverlapPct,
}: DriveCardProps) {
  const c = drive.character;
  const conf = vehicleConfidence(vehicle);
  const model = vehicle.selection.model;
  const riskNow = risk?.timeline[0];
  const tips = adaptedTips ?? fit?.tips ?? [];
  const chips = characterChips(c);
  return (
    <>
      {fit && <p className="dr-verdict">{fit.verdict}</p>}
      {fit && fit.cautions.length > 0 && (
        <ul className="dr-cautions">
          {fit.cautions.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {fit?.taste && (
        <p>
          <strong>
            Your taste {fit.taste.points >= 0 ? '+' : '−'}
            {Math.abs(Math.round(fit.taste.points))}:
          </strong>{' '}
          {fit.taste.text}
        </p>
      )}

      {risk && now !== undefined && <BestTime view={risk} now={now} timeZone={timeZone} />}

      <dl className="dr-figures">
        {c.elevationKnown && (
          <div>
            <dt>climbing</dt>
            <dd>{Math.round(metersToFeet(c.elevationGainM)).toLocaleString('en-US')} ft</dd>
          </div>
        )}
        {fit && (
          <>
            <div>
              <dt>{isElectricVehicle(vehicle) ? 'in electricity' : 'in fuel'}</dt>
              <dd>{costBandText(fit.fuel.costUsd, conf)}</dd>
            </div>
            <div>
              <dt>fit of 100</dt>
              <dd>{Math.round(fit.fitScore)}</dd>
            </div>
          </>
        )}
      </dl>

      <div className="dr-actions">
        <button type="button" className="btn primary" onClick={() => onPlan(drive)} disabled={planDisabled} aria-label={`Plan this drive: ${drive.name}`}>
          {planning ? (
            <>
              <span className="spinner" aria-hidden /> Planning…
            </>
          ) : (
            'Plan this drive'
          )}
        </button>
        <SaveButton drive={drive} />
      </div>
      {strip}

      <div className="dr-mores">
        {conditions && <More title="Weather, traffic and best times">{conditions}</More>}
        <More title={`Why it suits your ${model}`}>
          {fit && fit.reasons.length > 0 && (
            <ul className="sd-list">
              {fit.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
          <p>
            {shapeAndStart(drive, origin)}.{fit && ` Uses about ${fuelAmountBandText(isElectricVehicle(vehicle), fit.fuel, conf)}.`}
            {drivenOverlapPct ? ` You’ve driven ${drivenOverlapPct}% of it.` : ''}
          </p>
          {chips.length > 0 && (
            <ul className="dr-chips" aria-label="Road character">
              {chips.map((ch) => (
                <li key={ch.id} className="chip">
                  {ch.label}
                </li>
              ))}
            </ul>
          )}
        </More>
        {drive.highlights.length > 0 && (
          <More title="Best stretches">
            <ul className="sd-list">
              {drive.highlights.map((h) => (
                <li key={`${h.kind}-${h.startDistanceM}`}>
                  <strong>{HIGHLIGHT_LABEL[h.kind]}:</strong> {h.description}
                </li>
              ))}
            </ul>
          </More>
        )}
        {scenicStops && scenicStops.length > 0 && (
          <More title="Scenic stops nearby">
            <ul className="sd-list">
              {scenicStops.map((s, i) => (
                <li key={`${s.kind}-${s.lat.toFixed(4)}-${s.lng.toFixed(4)}-${i}`}>
                  <strong>{SCENIC_KIND_LABEL[s.kind]}:</strong> {s.name ? `${s.name}, ` : ''}at mile {(s.atDistanceM / 1609.344).toFixed(1)}
                </li>
              ))}
            </ul>
          </More>
        )}
        {tips.length > 0 && (
          <More title={`How to drive it${riskNow && conditionsAdverse(riskNow) ? " in today's conditions" : ''}`}>
            <ul className="dr-tips">
              {tips.map((t) => (
                <li key={t.id}>
                  <strong>{t.title}</strong>
                  <p>{t.body}</p>
                </li>
              ))}
            </ul>
          </More>
        )}
        <More title="Open in a maps app">
          <OpenInMaps route={drive.route} name={drive.name} size="sm" autoCheck={false} />
        </More>
      </div>
      <DroveItButton drive={drive} />
    </>
  );
}
