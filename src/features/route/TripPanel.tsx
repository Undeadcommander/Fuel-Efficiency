/** The top bar's dropdowns for the trip: its points and road choices, or when to leave. Full screen is the start screen. */
import { Suspense, useId } from 'react';
import { GpxImport } from '../../lazyScreens';
import type { HealthResponse } from '../../shared/api';
import { goTo } from '../../shell/goTo';
import { ChevronDown } from '../../shell/icons';
import { AvoidIcon, ExpandIcon, PlusIcon, SwapIcon } from '../../shell/menuIcons';
import { SwitchRow } from '../../shell/SwitchRow';
import { useAppStore } from '../../state/store';
import { LeavingPanel } from './LeavingPanel';
import { TripOptions, TripPoints, useTripForm } from './TripFields';
import '../../shell/panelParts.css';
import './TripPanel.css';
import { useLocationGate } from './useLocationGate';

const JOINED = { plus: <PlusIcon />, swap: <SwapIcon /> };

export interface TripPanelProps {
  part: 'trip' | 'leaving';
  health?: HealthResponse;
  /** The plan is on its way (or on screen): the panel can close. */
  onDone: () => void;
  onFullScreen: () => void;
}

export function TripPanel({ part, health, onDone, onFullScreen }: TripPanelProps) {
  return part === 'leaving' ? <LeavingPanel health={health} onDone={onDone} /> : <PointsPanel onDone={onDone} onFullScreen={onFullScreen} />;
}

function PointsPanel({ onDone, onFullScreen }: Pick<TripPanelProps, 'onDone' | 'onFullScreen'>) {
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
      <h2 className="sr-only">Your trip</h2>
      <TripPoints form={form} location={location} locate={locate} joined={JOINED} />
      {locked && (
        <Suspense fallback={<span className="muted">Loading…</span>}>
          <GpxImport fixedPath={fixedPath} meta={form.gpx} onImport={form.onImport} onRemove={form.onRemoveGpx} />
        </Suspense>
      )}
      <details className="tb-fold">
        <summary className="tb-row">
          <AvoidIcon /> <span className="tb-row-text">Roads to avoid</span> <ChevronDown size={16} />
        </summary>
        <div className="tb-fold-in">
          <TripOptions Row={SwitchRow} />
        </div>
      </details>
      {!current && blocker && (
        <p id={helpId} className="subtle trip-panel-help" aria-live="polite">
          {blocker}
        </p>
      )}
      <div className="tb-foot">
        <button type="button" onClick={onFullScreen}>
          <ExpandIcon size={18} /> Full screen
        </button>
        {current ? (
          !onPlan && (
            <button type="button" className="is-main" onClick={showPlan}>
              Open your drive plan
            </button>
          )
        ) : (
          <button type="submit" className="is-main" disabled={Boolean(blocker) || loading} aria-describedby={blocker ? helpId : undefined}>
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
        )}
      </div>
    </form>
  );
}
