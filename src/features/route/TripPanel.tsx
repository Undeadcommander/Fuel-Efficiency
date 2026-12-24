/** The top bar's dropdowns for the trip: its points and road choices, or when to leave. Full screen is the start screen. */
import { Suspense, useId } from 'react';
import { GpxImport } from '../../lazyScreens';
import { ExpandIcon } from '../../shell/icons';
import { useAppStore } from '../../state/store';
import { LeavingField, TripOptions, TripPoints, useTripForm } from './TripFields';
import { useLocationGate } from './useLocationGate';
import { goTo } from '../../shell/goTo';

export interface TripPanelProps {
  part: 'trip' | 'leaving';
  /** The plan is on its way (or on screen): the panel can close. */
  onDone: () => void;
  onFullScreen: () => void;
}

export function TripPanel({ part, onDone, onFullScreen }: TripPanelProps) {
  const form = useTripForm();
  const { location, locate } = useLocationGate();
  const fixedPath = useAppStore((s) => s.fixedPath);
  const onPlan = useAppStore((s) => s.step === 'plan');
  const helpId = useId();
  const { locked, blocker, loading, stale, routes } = form;
  const current = Boolean(routes.response) && !stale;
  const showPlan = () => {
    if (!onPlan) goTo('plan');
    onDone();
  };
  return (
    <form
      className="trip-panel stack"
      noValidate
      onSubmit={(e) => {
        form.onSubmit(e);
        if (!blocker && !loading) showPlan();
      }}
    >
      <div className="trip-panel-head">
        <h2>{part === 'trip' ? 'Your trip' : 'When you leave'}</h2>
        {part === 'trip' && (
          <button type="button" className="btn sm" onClick={onFullScreen}>
            <ExpandIcon size={18} /> Full screen
          </button>
        )}
      </div>
      {part === 'trip' ? (
        <>
          <TripPoints form={form} location={location} locate={locate} />
          {locked && (
            <Suspense fallback={<span className="muted">Loading…</span>}>
              <GpxImport fixedPath={fixedPath} meta={form.gpx} onImport={form.onImport} onRemove={form.onRemoveGpx} />
            </Suspense>
          )}
          <details className="start-more">
            <summary>
              <strong>Roads to avoid</strong>
            </summary>
            <TripOptions />
          </details>
        </>
      ) : (
        <LeavingField form={form} />
      )}
      {current ? (
        !onPlan && (
          <button type="button" className="btn primary" onClick={showPlan}>
            Open your drive plan
          </button>
        )
      ) : (
        <>
          <button type="submit" className="btn primary" disabled={Boolean(blocker) || loading} aria-describedby={blocker ? helpId : undefined}>
            {loading ? (
              <>
                <span className="spinner" aria-hidden /> Finding routes…
              </>
            ) : routes.response ? (
              'Update my drive'
            ) : (
              'Plan my drive'
            )}
          </button>
          {blocker && (
            <p id={helpId} className="subtle trip-panel-help" aria-live="polite">
              {blocker}
            </p>
          )}
        </>
      )}
    </form>
  );
}
