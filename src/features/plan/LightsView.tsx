/** The drive's traffic lights: what the plan expects, each light's own chance of red, and the defaults behind them. */
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { validControls } from '../../engine/cues/features';
import { rangeFill } from '../../shared/rangeFill';
import { isLight, signalKey } from '../../shared/signals';
import type { DrivePlan, RouteCandidate, SignalEstimate, TrafficControl } from '../../shared/types';
import { ChevronDown, ChevronLeft } from '../../shell/icons';
import { useAppStore } from '../../state/store';
import { isRightTurnAtControl, LightEditor, lightValues, sameLightValues, type LightValues } from './LightEditor';
import { mileText, smallDurationText } from './planFormat';
import { SignalSettingsPanel } from './SignalSettingsPanel';

export const expectedReds = (plan: DrivePlan): string => {
  const n = Math.round(plan.controls?.expectedRedLights ?? 0);
  return n === 0 ? 'no red lights' : `${n} red ${n === 1 ? 'light' : 'lights'}`;
};

/** `loading`: the route's stop signs and lights are still being looked up. */
export function LightsView({ plan, route, loading, onBack }: { plan: DrivePlan; route?: RouteCandidate; loading: boolean; onBack: () => void }) {
  const signals = useAppStore((s) => s.signals);
  const lights = useMemo(() => ((route && validControls(route)) ?? []).filter((c) => isLight(c.kind)), [route]);
  // Lights a few meters apart share one setting.
  const perKey = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of lights) m.set(signalKey(l), (m.get(signalKey(l)) ?? 0) + 1);
    return m;
  }, [lights]);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  const counted = plan.controls ? plan.controls.signals + plan.controls.pedestrianSignals : lights.length;
  return (
    <div className="plan-lights">
      <div className="ws-pad stack">
        <button type="button" className="ws-back" onClick={onBack}>
          <ChevronLeft /> The drive
        </button>
        <h1 className="ws-title" ref={heading} tabIndex={-1}>
          {plan.controls ? `Expect ${expectedReds(plan)}` : 'Traffic lights'}
        </h1>
        <p className="muted">
          {plan.controls
            ? `Stops and lights add about ${smallDurationText(plan.controls.expectedTimeS)}. If you know a light, tell us how often it is red and the plan follows.`
            : loading
              ? 'Checking stop signs and lights…'
              : 'Light data is not available for this route. The plan uses the usual settings below.'}
          {lights.length > counted && ' Each junction counts once. Lights at your destination are part of arriving.'}
        </p>
      </div>
      {lights.length > 0 && (
        <ol className="light-list">
          {lights.map((l, i) => {
            const key = signalKey(l);
            const estimate = signals.smartDefaults ? l.estimate : undefined;
            return (
              <LightRow
                key={`${key}-${i}`}
                n={i + 1}
                light={l}
                controlKey={key}
                values={lightValues(key, l.kind, signals, estimate)}
                estimate={estimate}
                sharedWith={(perKey.get(key) ?? 1) - 1}
                noTurnOnRed={l.turnOnRed === 'prohibited' && isRightTurnAtControl(l, route?.maneuvers)}
              />
            );
          })}
        </ol>
      )}
      <div className="ws-pad">
        <SignalSettingsPanel />
      </div>
    </div>
  );
}

interface LightRowProps {
  n: number;
  light: TrafficControl;
  controlKey: string;
  values: LightValues;
  estimate?: SignalEstimate;
  sharedWith: number;
  noTurnOnRed: boolean;
}

/** A city drive has a hundred of these, and setting one light changes the settings all of them read. */
const LightRow = memo(LightRowImpl, (a, b) =>
  a.n === b.n && a.light === b.light && a.controlKey === b.controlKey && a.estimate === b.estimate && a.sharedWith === b.sharedWith && a.noTurnOnRed === b.noTurnOnRed && sameLightValues(a.values, b.values),
);

function LightRowImpl({ n, light, controlKey: key, values, estimate, sharedWith, noTurnOnRed }: LightRowProps) {
  const setChance = useAppStore((s) => s.setSignalOverride);
  const setWait = useAppStore((s) => s.setSignalWaitOverride);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number>();
  const id = useId();
  const pct = draft ?? values.chancePct;
  const name = light.crossStreet ? `Light at ${light.crossStreet}` : light.kind === 'pedestrian-signal' ? 'Crosswalk light' : 'Traffic light';
  const commit = () => {
    if (draft === undefined) return;
    if (draft !== values.chancePct) setChance(key, draft / 100);
    setDraft(undefined);
  };
  return (
    <li className="light-row">
      <span className="light-n" aria-hidden>
        {n}
      </span>
      <div className="light-main">
        <div className="light-head">
          <label htmlFor={id}>
            <strong>{light.crossStreet ?? name}</strong> <span className="muted">{mileText(light.distanceM)}</span>
          </label>
          <span className="light-pct">{pct}% red</span>
        </div>
        <input
          id={id}
          type="range"
          className="range"
          min={0}
          max={100}
          step={5}
          value={pct}
          style={rangeFill(pct, 0, 100)}
          aria-label={`${name}, ${mileText(light.distanceM)}: chance of red`}
          aria-valuetext={`${pct}%`}
          onChange={(e) => setDraft(Number(e.target.value))}
          onPointerUp={commit}
          onKeyUp={commit}
          onBlur={commit}
        />
        <button type="button" className="light-more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {values.chanceCustom || values.waitCustom ? 'Your setting' : values.chanceEstimated ? 'Estimated for this light' : 'Usual setting'}
          {values.waitS !== undefined ? `, ${values.waitS} s wait` : ''}
          <ChevronDown size={16} />
        </button>
        {open && (
          <LightEditor
            controlKey={key}
            values={values}
            name={name}
            onChance={setChance}
            onWait={setWait}
            sharedWith={sharedWith}
            estimate={estimate}
            noTurnOnRed={noTurnOnRed}
          />
        )}
      </div>
    </li>
  );
}
