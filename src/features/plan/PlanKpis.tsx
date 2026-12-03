/** WORKSTREAM C: headline numbers for the selected plan vs a typical driver. */
import type { DrivePlan, VehicleProfile } from '../../shared/types';
import { formatDuration, formatUsd } from '../../shared/units';
import { clockTime, isElectricVehicle, mpgText, savedQuantity } from './planFormat';

export function PlanKpis({
  plan,
  vehicle,
  departureTime,
  timeZone,
}: {
  plan: DrivePlan;
  vehicle?: VehicleProfile;
  departureTime?: string;
  /** Route start zone for the arrival clock. */
  timeZone?: string;
}) {
  const electric = isElectricVehicle(vehicle);
  const saved = savedQuantity(vehicle, plan.estimate, plan.baselineEstimate);
  const usd = plan.baselineEstimate.costUsd - plan.estimate.costUsd;
  const co2 = plan.baselineEstimate.co2Kg - plan.estimate.co2Kg;
  const dep = departureTime ? new Date(departureTime) : undefined;
  const arrive = dep && !Number.isNaN(dep.getTime()) ? clockTime(new Date(dep.getTime() + plan.travelTimeS * 1000).toISOString(), timeZone) : undefined;
  const better = plan.estimate.mpg >= plan.baselineEstimate.mpg;

  return (
    <div className="plan-kpis">
      <div className="kpi">
        <span className="kpi-label">{electric ? 'Your MPGe' : 'Your MPG'}</span>
        <span className="kpi-value">{mpgText(vehicle, plan.estimate.mpg)}</span>
        <span className="kpi-sub">vs {Math.round(plan.baselineEstimate.mpg)} for a typical driver</span>
      </div>
      <div className="kpi">
        <span className="kpi-label">{saved.value >= 0 ? 'You save' : 'Extra cost'}</span>
        <span className="kpi-value">{formatUsd(Math.abs(usd))}</span>
        <span className="kpi-sub">
          {saved.text} {saved.value >= 0 ? 'less' : 'more'} {electric ? 'energy' : 'fuel'} · trip {formatUsd(plan.estimate.costUsd)}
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
  );
}
