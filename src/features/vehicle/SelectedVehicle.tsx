/** The chosen car: EPA ratings, powertrain badges, and how we modeled it. */
import { useId, useMemo } from 'react';
import { estimateStyle } from '../../engine/coach';
import { EXACT, type UpgradeAction, approxPower, approxRpmBand, approxSeconds, approxWeightLb, ratingSource, vehicleConfidence } from '../../engine/vehicleData/confidence';
import { isMotorDriven, isPlugInGasElectric } from '../../shared/powertrain';
import type { VehicleProfile } from '../../shared/types';
import { msToMph } from '../../shared/units';
import { CLASS_LABEL, DRIVETRAIN_LABEL, POWERTRAIN_LABEL, SOURCE_LABEL, TRANSMISSION_LABEL, ratingUnit, steadyRatingAt } from './vehicleUi';
import './SelectedVehicle.css';

const lb = (kg: number) => `${(Math.round(kg / 0.45359237 / 10) * 10).toLocaleString('en-US')} lb`;
const SPEEDS = [30, 45, 55, 65, 75];
/** The owner typed it in (or the fuel log learned it): show it as given, never as a range. */
const confirmed = (source: string | undefined) => source === 'owner' || source === 'learned';

export function SelectedVehicle({
  vehicle,
  onClear,
  onUpgrade,
}: {
  vehicle: VehicleProfile;
  onClear: () => void;
  /** Called when the owner taps the upgrade prompt. Without it the prompt is shown as text only. */
  onUpgrade?: (id: UpgradeAction['id']) => void;
}) {
  const conf = useMemo(() => vehicleConfidence(vehicle), [vehicle]);
  const upgrade = conf.upgrade;
  const upgradeDetailId = useId();
  const unit = ratingUnit(vehicle);
  const epa = vehicle.epa;
  const source = ratingSource(vehicle);
  const ratingLabel = source === 'epa' ? 'EPA' : source === 'owner' ? 'Your' : 'Est.';
  const flatOut = useMemo(() => estimateStyle(vehicle, 100).maxZeroTo45S, [vehicle]);
  const steady = useMemo(() => SPEEDS.map((mph) => ({ mph, rating: steadyRatingAt(vehicle, mph) })), [vehicle]);
  const electricish = vehicle.powertrain === 'electric' || vehicle.powertrain === 'hydrogen';
  const greenish = electricish || vehicle.powertrain === 'hybrid' || isPlugInGasElectric(vehicle.powertrain);
  const gears =
    vehicle.transmission === 'single-speed' || !vehicle.gears ? '' : `${vehicle.gears}-speed `;

  return (
    <section className="card vp-selected" aria-labelledby="vp-selected-title">
      <div className="row between wrap gap-sm">
        <div className="stack gap-xs grow">
          <span className="eyebrow">Your car · {SOURCE_LABEL[vehicle.selection.source]}</span>
          <h2 id="vp-selected-title" className="vp-selected-title">
            {vehicle.label}
          </h2>
        </div>
        <button type="button" className="btn ghost sm" onClick={onClear}>
          Clear
        </button>
      </div>

      <div className="row wrap gap-sm" aria-label="Powertrain">
        <span className={`badge ${greenish ? 'eco' : ''}`}>{POWERTRAIN_LABEL[vehicle.powertrain]}</span>
        <span className="badge">
          {gears}
          {vehicle.transmission === 'cvt' && (vehicle.powertrain === 'hybrid' || vehicle.powertrain === 'plugin-hybrid')
            ? 'eCVT (hybrid)'
            : TRANSMISSION_LABEL[vehicle.transmission]}
        </span>
        <span className="badge">{DRIVETRAIN_LABEL[vehicle.drivetrain]}</span>
        <span className="badge">{CLASS_LABEL[vehicle.vehicleClass]}</span>
        {vehicle.forcedInduction && <span className="badge fun">{epa?.supercharged ? 'Supercharged' : 'Turbo'}</span>}
        {vehicle.regenCapable && <span className="badge info">Regenerative braking</span>}
        {vehicle.startStop && !isMotorDriven(vehicle.powertrain) && <span className="badge">Auto start-stop</span>}
      </div>

      <div className="vp-confidence">
        <span className={`badge ${conf.tier >= 2 ? 'eco' : 'info'}`}>{conf.label}</span>
        {conf.numbers !== 'exact' && <span className="subtle">Numbers for your car are estimates, shown as ranges.</span>}
      </div>
      {upgrade && (
        <div className="vp-upgrade">
          {onUpgrade ? (
            <button type="button" className="btn sm" aria-describedby={upgradeDetailId} onClick={() => onUpgrade(upgrade.id)}>
              {upgrade.label}
            </button>
          ) : (
            <strong>{upgrade.label}</strong>
          )}
          <span id={upgradeDetailId} className="subtle">
            {upgrade.detail}
          </span>
        </div>
      )}

      <div className="vp-kpis">
        <div className="kpi">
          <span className="kpi-label">{ratingLabel} city</span>
          <span className="kpi-value">{vehicle.ratedCityMpg}</span>
          <span className="kpi-sub">{unit}</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">{ratingLabel} highway</span>
          <span className="kpi-value">{vehicle.ratedHighwayMpg}</span>
          <span className="kpi-sub">{unit}</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">{ratingLabel} combined</span>
          <span className="kpi-value">{vehicle.ratedCombinedMpg}</span>
          <span className="kpi-sub">{unit}</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">0-45 mph</span>
          <span className="kpi-value">{approxSeconds(flatOut, conf)} s</span>
          <span className="kpi-sub">flat out (est.)</span>
        </div>
      </div>

      {isPlugInGasElectric(vehicle.powertrain) && epa && (epa.evRangeMi || epa.electricMpge) && (
        <p className="muted">
          On battery: {epa.evRangeMi ? `${epa.evRangeMi} mi electric range` : ''}
          {epa.evRangeMi && epa.electricMpge ? ', ' : ''}
          {epa.electricMpge ? `${epa.electricMpge.combined} MPGe` : ''}.{' '}
          {vehicle.powertrain === 'extended-range-ev'
            ? 'The ratings above are for driving on the range extender once the battery is used.'
            : 'The ratings above are for hybrid driving once the battery is used.'}
        </p>
      )}
      {vehicle.powertrain === 'electric' && epa?.evRangeMi && (
        <p className="muted">
          EPA range {epa.evRangeMi} mi{epa.kwhPer100Mi ? ` · ${epa.kwhPer100Mi.toFixed(0)} kWh per 100 mi` : ''}.
        </p>
      )}
      {source === 'estimated' && (
        <div className="alert info">These ratings are physics estimates. Add your real MPG under "Enter manually" for sharper advice.</div>
      )}

      <details className="vp-model-details">
        <summary>How we modeled your car</summary>
        <div className="stack">
          <dl className="vp-specs">
            <div>
              <dt>Weight (with driver)</dt>
              <dd>{conf.numbers === 'exact' || confirmed(vehicle.provenance?.massKg) ? lb(vehicle.massKg) : approxWeightLb(vehicle.massKg, conf)}</dd>
            </div>
            <div>
              <dt>Peak power</dt>
              <dd>{approxPower(vehicle.peakPowerKw / 0.7457, 'hp', confirmed(vehicle.provenance?.peakPowerKw) ? EXACT : conf)}</dd>
            </div>
            <div>
              <dt>Drag</dt>
              <dd>
                Cd {vehicle.dragCoefficient.toFixed(2)} × {vehicle.frontalAreaM2.toFixed(1)} m²
              </dd>
            </div>
            <div>
              <dt>Rolling resistance</dt>
              <dd>{vehicle.rollingResistance.toFixed(4)}</dd>
            </div>
            <div>
              <dt>Best efficiency</dt>
              <dd>{Math.round(vehicle.drivetrainEfficiency * 100)}% to the wheels</dd>
            </div>
            <div>
              <dt>Sweet-spot cruise</dt>
              <dd>
                {Math.round(msToMph(vehicle.sweetSpotSpeedMs.min))}-{Math.round(msToMph(vehicle.sweetSpotSpeedMs.max))} mph
              </dd>
            </div>
            {vehicle.efficientRpm && (
              <div>
                <dt>Efficient engine speed</dt>
                <dd>
                  {conf.numbers === 'exact'
                    ? `${vehicle.efficientRpm.min.toLocaleString('en-US')}-${vehicle.efficientRpm.max.toLocaleString('en-US')} rpm`
                    : approxRpmBand(vehicle.efficientRpm.min, vehicle.efficientRpm.max, conf)}
                </dd>
              </div>
            )}
          </dl>

          <div className="table-scroll">
            <table className="vp-steady">
              <caption className="subtle">Steady-speed {unit} on level road, warm {electricish ? 'battery' : 'engine'}</caption>
              <thead>
                <tr>
                  {steady.map((s) => (
                    <th key={s.mph} scope="col">
                      {s.mph} mph
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  {steady.map((s) => (
                    <td key={s.mph}>{s.rating ? Math.round(s.rating) : '–'}</td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>

          <ul className="vp-assumptions">
            {vehicle.assumptions.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </div>
      </details>
    </section>
  );
}
