/**
 * "Log this drive" (personalization phase 4): after driving a planned route, the owner can add the trip computer's
 * MPG (or the fuel used) to the car's fuel log. The entry stores what the rated-only model expected for the plan, so
 * three usable entries correct the estimates (see FuelLog in src/features/vehicle).
 */
import { useId, useState } from 'react';
import { KWH_PER_GGE, carKey } from '../../engine/vehicleData/tuning';
import type { DrivePlan, VehicleProfile } from '../../shared/types';
import { metersToMiles } from '../../shared/units';
import { unsavedNote, useOwnerData } from '../../state/ownerData';
import './LogThisDrive.css';

const today = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const parse = (t: string) => (t.trim() ? Number(t.trim().replace(/,/g, '')) : Number.NaN);

type Method = 'mpg' | 'fuel';

export function LogThisDrive({ plan, vehicle }: { plan: DrivePlan; vehicle: VehicleProfile }) {
  const addLogEntry = useOwnerData((s) => s.addLogEntry);
  const planMiles = plan.profile.length ? metersToMiles(plan.profile[plan.profile.length - 1].distanceM) : 0;
  const kwh = vehicle.fuel.unit === 'kWh' || vehicle.powertrain === 'electric';
  const mpgName = kwh ? 'MPGe' : 'MPG';
  const unitName = kwh ? 'kWh' : 'gallons';
  const ids = { miles: useId(), method: useId(), value: useId(), error: useId() };

  const [miles, setMiles] = useState(planMiles >= 0.1 ? String(Number(planMiles.toFixed(1))) : '');
  const [method, setMethod] = useState<Method>('mpg');
  const [value, setValue] = useState('');
  const [error, setError] = useState<{ field?: 'miles' | 'value'; text: string } | undefined>();
  const [message, setMessage] = useState('');

  if (vehicle.powertrain === 'hydrogen') return null;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setMessage('');
    const distanceMi = parse(miles);
    const v = parse(value);
    if (!Number.isFinite(distanceMi) || distanceMi < 0.1 || distanceMi > 5000)
      return setError({ field: 'miles', text: 'Enter the miles you drove, between 0.1 and 5,000.' });
    if (!Number.isFinite(v) || v <= 0)
      return setError({ field: 'value', text: method === 'mpg' ? `Enter the trip computer’s ${mpgName}.` : `Enter the ${unitName} used.` });
    const amount = method === 'fuel' ? v : kwh ? (distanceMi / v) * KWH_PER_GGE : distanceMi / v;
    if (amount < 0.01 || amount > 1000)
      return setError({
        field: 'value',
        text: amount < 0.01 ? 'That drive used too little to measure. Log a longer one.' : `Enter the ${unitName} used, up to 1,000.`,
      });
    // The plan's estimate as rated (the fuel-log correction divided back out).
    const expectedMpg = plan.estimate.mpg / (vehicle.realWorldFactor ?? 1);
    if (!(expectedMpg >= 1 && expectedMpg <= 500))
      return setError({ text: 'This route’s estimate is too unusual to learn from (it’s mostly downhill), so it can’t be logged.' });
    try {
      addLogEntry(carKey(vehicle), { date: today(), kind: 'trip', distanceMi, amount: Number(amount.toFixed(3)), unit: kwh ? 'kWh' : 'gal', expectedMpg });
      setError(undefined);
      setValue('');
      setMessage(`Drive added to your fuel log.${unsavedNote()}`);
    } catch {
      setError({ text: 'That entry couldn’t be saved. Check the numbers and try again.' });
    }
  };

  return (
    <details className="log-drive">
      <summary>Log this drive</summary>
      <form className="stack" onSubmit={submit} noValidate aria-label="Log this drive">
        <p className="subtle">Add what your car reported so estimates match how it really does. Only log drives you followed. Stays on this device unless you sign in; then it syncs with your account.</p>
        <div className="log-drive-fields">
          <div className="field">
            <label htmlFor={ids.miles}>Miles driven</label>
            <input
              id={ids.miles}
              className="input"
              inputMode="decimal"
              autoComplete="off"
              value={miles}
              aria-invalid={error?.field === 'miles' ? true : undefined}
              aria-describedby={error?.field === 'miles' ? ids.error : undefined}
              onChange={(e) => setMiles(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.method}>I have</label>
            <select id={ids.method} className="select" value={method} onChange={(e) => setMethod(e.target.value as Method)}>
              <option value="mpg">Trip computer {mpgName}</option>
              <option value="fuel">{kwh ? 'Energy used (kWh)' : 'Fuel used (gallons)'}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor={ids.value}>{method === 'mpg' ? `Trip computer ${mpgName}` : kwh ? 'kWh used' : 'Gallons used'}</label>
            <input
              id={ids.value}
              className="input"
              inputMode="decimal"
              autoComplete="off"
              value={value}
              aria-invalid={error?.field === 'value' ? true : undefined}
              aria-describedby={error?.field === 'value' ? ids.error : undefined}
              onChange={(e) => setValue(e.target.value)}
            />
          </div>
        </div>
        {error && (
          <span id={ids.error} className="log-drive-error" role="alert">
            {error.text}
          </span>
        )}
        <div className="row wrap gap-sm">
          <button type="submit" className="btn sm">
            Add to fuel log
          </button>
        </div>
        <p role="status" aria-live="polite" className="subtle">
          {message}
        </p>
      </form>
    </details>
  );
}
