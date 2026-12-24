/** "How we modeled your car": the numbers behind the advice, and where they came from. */
import { useMemo } from 'react';
import { estimateStyle } from '../../engine/coach';
import { EXACT, approxPower, approxRpmBand, approxSeconds, approxWeightLb, ratingSource, vehicleConfidence } from '../../engine/vehicleData/confidence';
import { isPlugInGasElectric } from '../../shared/powertrain';
import type { VehicleProfile } from '../../shared/types';
import { msToMph } from '../../shared/units';
import { CLASS_LABEL, POWERTRAIN_LABEL, SOURCE_LABEL, ratingUnit, steadyRatingAt } from './vehicleUi';

const lb = (kg: number) => `${(Math.round(kg / 0.45359237 / 10) * 10).toLocaleString('en-US')} lb`;
const SPEEDS = [30, 45, 55, 65, 75];
/** The owner typed it in (or the fuel log learned it): show it as given, never as a range. */
const confirmed = (source: string | undefined) => source === 'owner' || source === 'learned';

export function CarModel({ vehicle, overview, onForget }: { vehicle: VehicleProfile; overview?: string; onForget: () => void }) {
  const conf = useMemo(() => vehicleConfidence(vehicle), [vehicle]);
  const unit = ratingUnit(vehicle);
  const epa = vehicle.epa;
  const source = ratingSource(vehicle);
  const steady = useMemo(() => SPEEDS.map((mph) => ({ mph, rating: steadyRatingAt(vehicle, mph) })), [vehicle]);
  const flatOut = useMemo(() => estimateStyle(vehicle, 100).maxZeroTo45S, [vehicle]);
  const electricish = vehicle.powertrain === 'electric' || vehicle.powertrain === 'hydrogen';

  return (
    <>
      <h2 className="ws-title" tabIndex={-1}>
        How we modeled your car
      </h2>
      <p className="muted">
        {conf.label}. {conf.numbers !== 'exact' && 'Numbers for your car are estimates, shown as ranges.'}
      </p>
      {overview && <p className="car-prose">{overview}</p>}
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
        <div className="alert info">These ratings are physics estimates. Update your car with its real MPG for sharper advice.</div>
      )}

      <p className="muted">
        {POWERTRAIN_LABEL[vehicle.powertrain]}, {CLASS_LABEL[vehicle.vehicleClass].toLowerCase()}. {SOURCE_LABEL[vehicle.selection.source]}.
      </p>
      <div className="car-columns">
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
              <dt>0-45 mph, flat out</dt>
              <dd>{approxSeconds(flatOut, conf)} s</dd>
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

        </div>
        <ul className="vp-assumptions">
          {vehicle.assumptions.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
      </div>
      <div>
        <button type="button" className="btn" onClick={onForget}>
          Remove this car
        </button>
      </div>
    </>
  );
}
