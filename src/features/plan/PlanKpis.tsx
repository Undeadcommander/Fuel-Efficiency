/** WORKSTREAM C: headline numbers for the selected plan vs a typical driver. */
import { isLight } from '../../shared/signals';
import type { DrivePlan, VehicleProfile } from '../../shared/types';
import { formatDuration, formatUsd } from '../../shared/units';
import { useAppStore } from '../../state/store';
import { LogThisDrive } from './LogThisDrive';
import { clockTime, costBandText, isElectricVehicle, mpgBandText, savedQuantity, smallDurationText, smallFuelText } from './planFormat';

export function PlanKpis({
  plan,
  vehicle,
  departureTime,
  timeZone,
  controlsLoading = false,
  smartDefaults: smartDefaultsProp,
  hasEstimatedLights: hasEstimatedLightsProp,
}: {
  plan: DrivePlan;
  vehicle?: VehicleProfile;
  departureTime?: string;
  /** Route start zone for the arrival clock. */
  timeZone?: string;
  /** The route's stop signs and lights are still being looked up. */
  controlsLoading?: boolean;
  /** Override smartDefaults from store (mainly for tests). */
  smartDefaults?: boolean;
  /** Override whether the selected route has estimated lights (mainly for tests). */
  hasEstimatedLights?: boolean;
}) {
  const storeSmartDefaults = useAppStore((s) => s.signals.smartDefaults);
  const storeHasEstimatedLights = useAppStore((s) => {
    const id = s.plan?.routeId ?? s.routes.selectedRouteId;
    const route = s.routes.scored.find((r) => r.route.id === id)?.route;
    return Boolean(route?.trafficControls?.some((c) => isLight(c.kind) && c.estimate !== undefined));
  });
  const smartDefaults = smartDefaultsProp ?? storeSmartDefaults;
  const hasEstimatedLights = hasEstimatedLightsProp ?? storeHasEstimatedLights;
  const electric = isElectricVehicle(vehicle);
  const saved = savedQuantity(vehicle, plan.estimate, plan.baselineEstimate);
  const usd = plan.baselineEstimate.costUsd - plan.estimate.costUsd;
  const co2 = plan.baselineEstimate.co2Kg - plan.estimate.co2Kg;
  const dep = departureTime ? new Date(departureTime) : undefined;
  const arrive = dep && !Number.isNaN(dep.getTime()) && Number.isFinite(plan.travelTimeS) ? clockTime(new Date(dep.getTime() + plan.travelTimeS * 1000).toISOString(), timeZone) : undefined;
  const better = plan.estimate.mpg >= plan.baselineEstimate.mpg;
  const controls = plan.controls;
  const totalLights = controls ? controls.signals + controls.pedestrianSignals : 0;
  // EVs and start-stop engines burn next to nothing while stopped: say "~0", not "<0.01".
  const engineOffAtStops = electric || Boolean(vehicle?.startStop);
  // Nothing to say when the route never idles (or the engine reports no idle figures).
  const hasIdle =
    controls !== undefined && Number.isFinite(controls.expectedIdleS) && Number.isFinite(controls.idleFuel) && (controls.expectedIdleS > 0 || controls.idleFuel > 0);

  return (
    <div className="stack">
      <div className="plan-kpis">
        <div className="kpi">
          <span className="kpi-label">{electric ? 'Your MPGe' : 'Your MPG'}</span>
          <span className="kpi-value">{mpgBandText(vehicle, plan.estimate.mpg)}</span>
          <span className="kpi-sub">vs {Math.round(plan.baselineEstimate.mpg)} for a typical driver</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">{saved.value >= 0 ? 'You save' : 'Extra cost'}</span>
          <span className="kpi-value">{formatUsd(Math.abs(usd))}</span>
          <span className="kpi-sub">
            {saved.text} {saved.value >= 0 ? 'less' : 'more'} {electric ? 'energy' : 'fuel'} · trip {costBandText(vehicle, plan.estimate.costUsd)}
          </span>
        </div>
        <div className="kpi">
          <span className="kpi-label">Travel time</span>
          <span className="kpi-value">{formatDuration(plan.travelTimeS)}</span>
          <span className="kpi-sub">{arrive ? `Arrive about ${arrive}` : 'Including traffic'}</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">CO₂</span>
          <span className="kpi-value">{plan.estimate.co2Kg.toFixed(1)} kg</span>
          <span className="kpi-sub">{co2 >= 0.05 ? `${co2.toFixed(1)} kg less than typical` : better ? 'About the same as typical' : 'A little more than typical'}</span>
        </div>
      </div>

      {controls ? (
        <div className="plan-controls-summary row wrap between gap-sm" role="group" aria-label="Traffic controls summary">
          <span className="plan-controls-counts">
            <strong>
              {totalLights} {totalLights === 1 ? 'light' : 'lights'} · {controls.stopSigns}{' '}
              {controls.stopSigns === 1 ? 'stop sign' : 'stop signs'}
            </strong>
            {controls.yields > 0 && (
              <span className="subtle">
                {' '}
                · {controls.yields} {controls.yields === 1 ? 'yield' : 'yields'}
              </span>
            )}
          </span>
          <span className="plan-controls-cost muted">
            ≈{Number(controls.expectedRedLights.toFixed(1))} red lights expected · Stops cost ≈ {smallFuelText(vehicle, controls.expectedFuel)} ·{' '}
            {smallDurationText(controls.expectedTimeS)}
          </span>
          {hasIdle && (
            <span className="plan-controls-idle muted">
              Idling at stops ≈ {smallDurationText(controls.expectedIdleS)} ·{' '}
              {smallFuelText(vehicle, controls.idleFuel, engineOffAtStops)}
              {engineOffAtStops && controls.expectedIdleS > 0 ? (
                <span className="subtle"> ({electric ? 'no engine to idle' : 'engine stops at lights'})</span>
              ) : null}
            </span>
          )}
        </div>
      ) : controlsLoading ? (
        <p className="subtle plan-controls-note" role="status">
          Checking stop signs and lights…
        </p>
      ) : (
        <p className="subtle plan-controls-note">Stop sign &amp; light data unavailable for this route.</p>
      )}
      {smartDefaults && hasEstimatedLights && (
        <p className="muted plan-controls-note">Light timings estimated per intersection</p>
      )}
      {vehicle && <LogThisDrive key={`${vehicle.id}|${plan.routeId}|${plan.profile.length}`} plan={plan} vehicle={vehicle} />}
    </div>
  );
}
