/**
 * Phone map view overlay (WORKSTREAM D): a "List" button and, under it, the selected drive's mini card (‹ › to step
 * through the drives, Details, Plan this drive). While the area changed, a search runs, or a box is being drawn,
 * the card says so instead.
 */
import { formatDuration, formatMiles } from '../../shared/units';
import type { DriveFit, SpiritedDrive } from '../../shared/types';
import { RiskBadge } from './conditions/DriveRisk';
import type { DriveRiskView } from './conditions/useDriveRisks';
import { fitBadgeClass } from './driveFormat';

export type MapOverlayState =
  | { kind: 'drawing'; onCancel: () => void }
  | { kind: 'loading'; text: string; onCancel?: () => void }
  | { kind: 'stale'; canFind: boolean; onFind: () => void; onEditArea: () => void; onUndo?: () => void }
  | { kind: 'empty' }
  | {
      kind: 'drive';
      drive: SpiritedDrive;
      fit?: DriveFit;
      risk?: DriveRiskView;
      rank: number;
      total: number;
      planning: boolean;
      planDisabled: boolean;
      onPrev: () => void;
      onNext: () => void;
      onDetails: () => void;
      onPlan: () => void;
    };

export function MobileMapOverlay({ state, onList }: { state: MapOverlayState; onList: () => void }) {
  return (
    <div className="sd-map-overlay">
      {state.kind !== 'drawing' && (
        <button type="button" className="btn sd-view-toggle" onClick={onList}>
          <ListIcon /> List
        </button>
      )}
      <div className="card sd-mini" role="group" aria-label="Selected drive">
        <OverlayBody state={state} onList={onList} />
      </div>
    </div>
  );
}

function OverlayBody({ state, onList }: { state: MapOverlayState; onList: () => void }) {
  switch (state.kind) {
    case 'drawing':
      return (
        <div className="row gap-sm sd-mini-row">
          <p className="sd-grow sd-mini-text">Drag on the map to draw the area.</p>
          <button type="button" className="btn sm" onClick={state.onCancel}>
            Cancel
          </button>
        </div>
      );
    case 'loading':
      return (
        <div className="row gap-sm sd-mini-row" role="status">
          <span className="spinner" aria-hidden />
          <p className="sd-grow sd-mini-text">{state.text}</p>
          {state.onCancel && (
            <button type="button" className="btn sm" onClick={state.onCancel}>
              Cancel
            </button>
          )}
        </div>
      );
    case 'stale':
      return (
        <div className="stack gap-sm">
          <p className="sd-mini-text">You moved the area. Search it to update the drives.</p>
          <div className="row gap-sm wrap">
            <button type="button" className="btn primary sm sd-grow" disabled={!state.canFind} onClick={state.onFind}>
              Find drives here
            </button>
            {state.onUndo && (
              <button type="button" className="btn sm" onClick={state.onUndo}>
                Undo
              </button>
            )}
            <button type="button" className="btn sm" onClick={state.onEditArea}>
              Edit area
            </button>
          </div>
        </div>
      );
    case 'empty':
      return (
        <div className="row gap-sm sd-mini-row">
          <p className="sd-grow sd-mini-text">No drives to show on the map.</p>
          <button type="button" className="btn sm" onClick={onList}>
            See why
          </button>
        </div>
      );
    case 'drive': {
      const { drive, fit, risk, rank, total } = state;
      const riskNow = risk?.timeline[0];
      return (
        <div className="stack gap-sm">
          <div className="row gap-sm sd-mini-row">
            <button type="button" className="btn icon sm" onClick={state.onPrev} disabled={total < 2} aria-label="Previous drive">
              ‹
            </button>
            <div className="sd-grow sd-mini-head">
              <p className="sd-mini-title">
                <span className="sd-rank" aria-hidden>
                  {rank}
                </span>
                <span className="sr-only">
                  Drive {rank} of {total}:{' '}
                </span>
                <span className="sd-mini-name">{drive.name}</span>
              </p>
              <p className="subtle sd-mini-meta">
                {formatMiles(drive.route.lengthM)}
                {fit ? ` · ${formatDuration(fit.timeS)}` : ''}
              </p>
            </div>
            <button type="button" className="btn icon sm" onClick={state.onNext} disabled={total < 2} aria-label="Next drive">
              ›
            </button>
          </div>
          {(fit || riskNow) && (
            <div className="row gap-xs wrap">
              {fit && <span className={`badge ${fitBadgeClass(fit.fitScore)}`}>{Math.round(fit.fitScore)} fit</span>}
              {riskNow && <RiskBadge risk={riskNow} />}
            </div>
          )}
          <div className="row gap-sm">
            <button type="button" className="btn sm sd-grow" onClick={state.onDetails}>
              Details
            </button>
            <button
              type="button"
              className="btn primary sm sd-grow"
              onClick={state.onPlan}
              disabled={state.planDisabled}
              aria-label={`Plan this drive: ${drive.name}`}
            >
              {state.planning ? (
                <>
                  <span className="spinner" aria-hidden /> Planning…
                </>
              ) : (
                'Plan this drive'
              )}
            </button>
          </div>
        </div>
      );
    }
  }
}

export function ListIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="2.5" cy="4" r="1" fill="currentColor" />
      <circle cx="2.5" cy="8" r="1" fill="currentColor" />
      <circle cx="2.5" cy="12" r="1" fill="currentColor" />
    </svg>
  );
}

export function MapIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M1.5 3.5l4-1.5 5 1.5 4-1.5v10.5l-4 1.5-5-1.5-4 1.5z M5.5 2v10.5M10.5 3.5V14" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}
