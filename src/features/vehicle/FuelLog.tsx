/**
 * The fuel log (personalization phase 4): fill-ups and trip-computer readings for the current car, kept on this device.
 * Three usable entries correct every estimate to how the car really does (fitted in `fitRealWorld`; the app store
 * re-applies it when the log changes). Each entry stores its baseline: the combined rating for a fill-up, the plan's
 * estimate for a logged drive.
 */
import { useId, useMemo, useState } from 'react';
import {
  MAX_CORRECTION,
  MIN_LOG_ENTRIES,
  carKey,
  entryMpg,
  fitRealWorld,
  usableEntries,
} from '../../engine/vehicleData/tuning';
import { isPlugInGasElectric } from '../../shared/powertrain';
import type { FuelLogEntry, VehicleProfile } from '../../shared/types';
import { CloseIcon } from '../../shell/icons';
import { unsavedNote, useOwnerData } from '../../state/ownerData';
import './FuelLog.css';
import './TuneMyCar.css';

const NO_ENTRIES: FuelLogEntry[] = [];

/** Today as yyyy-mm-dd in the device's time zone. */
export function todayIso(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** Whether to log in kWh (battery EVs) rather than gallons. */
export const logUnit = (v: VehicleProfile): 'gal' | 'kWh' => (v.fuel.unit === 'kWh' || v.powertrain === 'electric' ? 'kWh' : 'gal');

const parsePositive = (text: string): number => {
  const t = text.trim().replace(/,/g, '');
  return t ? Number(t) : Number.NaN;
};

export const MPG_NAME = (unit: 'gal' | 'kWh') => (unit === 'kWh' ? 'MPGe' : 'MPG');

export function FuelLog({ vehicle }: { vehicle: VehicleProfile }) {
  if (vehicle.powertrain === 'hydrogen') {
    return (
      <>
        <h2 className="ws-title" tabIndex={-1}>
          Fuel log
        </h2>
        <p className="muted">The fuel log isn’t available for hydrogen cars yet.</p>
      </>
    );
  }
  return <LogBody key={carKey(vehicle)} vehicle={vehicle} />;
}

function LogBody({ vehicle }: { vehicle: VehicleProfile }) {
  const key = carKey(vehicle);
  const log = useOwnerData((s) => s.fuelLog[key]) ?? NO_ENTRIES;
  const addLogEntry = useOwnerData((s) => s.addLogEntry);
  const removeLogEntry = useOwnerData((s) => s.removeLogEntry);
  const clearLog = useOwnerData((s) => s.clearLog);

  const unit = logUnit(vehicle);
  const amountName = unit === 'kWh' ? 'kWh' : 'gallons';
  const plugIn = isPlugInGasElectric(vehicle.powertrain);

  const dateId = useId();
  const milesId = useId();
  const amountId = useId();
  const [date, setDate] = useState(todayIso);
  const [miles, setMiles] = useState('');
  const [amount, setAmount] = useState('');
  const [errors, setErrors] = useState<{ date?: string; miles?: string; amount?: string; form?: string }>({});
  const [message, setMessage] = useState('');
  const [confirming, setConfirming] = useState(false);

  const sorted = useMemo(() => [...log].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)), [log]);
  const usableIds = useMemo(() => new Set(usableEntries(log).map((e) => e.id)), [log]);
  const fit = useMemo(() => fitRealWorld(log), [log]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: typeof errors = {};
    const today = todayIso();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00`))) next.date = 'Pick the date of the fill-up.';
    else if (date > today) next.date = 'The date can’t be in the future.';
    const distanceMi = parsePositive(miles);
    if (!Number.isFinite(distanceMi) || distanceMi < 0.1 || distanceMi > 5000) next.miles = 'Enter the miles driven since the last fill, between 0.1 and 5,000.';
    const amt = parsePositive(amount);
    if (!Number.isFinite(amt) || amt < 0.01 || amt > 1000) next.amount = `Enter the ${amountName} added, between 0.01 and 1,000.`;
    if (next.date || next.miles || next.amount) {
      setErrors(next);
      setMessage('');
      return;
    }
    try {
      // A tank is mixed driving, so the baseline is the combined rating. The style slider is what the owner aims
      // for, not how the tank was driven: an Eco setting must not make every normal tank look like a shortfall.
      const expectedMpg = vehicle.ratedCombinedMpg;
      addLogEntry(key, { date, kind: 'fill-up', distanceMi, amount: amt, unit, expectedMpg });
      setErrors({});
      setMiles('');
      setAmount('');
      setMessage(`Fill-up added.${unsavedNote()}`);
    } catch {
      setErrors({ form: 'That entry couldn’t be saved. Check the numbers and try again.' });
      setMessage('');
    }
  };

  const status = () => {
    if (fit.factor === undefined) {
      return `${fit.needed} more fill-up${fit.needed === 1 ? '' : 's'} to correct your estimates.`;
    }
    const pct = Math.round(Math.abs(fit.factor - 1) * 100);
    const capped = fit.raw !== undefined && Math.abs(fit.raw - fit.factor) > 1e-6;
    const base =
      pct === 0
        ? 'Your car does about as well as rated; estimates are adjusted.'
        : `Your car does about ${pct}% ${fit.factor > 1 ? 'better' : 'worse'} than rated; estimates are adjusted.`;
    return capped ? `${base} Adjustments are capped at ${Math.round(MAX_CORRECTION * 100)}%.` : base;
  };

  const offBy = fit.factor === undefined ? undefined : Math.round((fit.factor - 1) * 100);
  const title = offBy === undefined ? 'Fuel log' : offBy === 0 ? 'Right on its rating' : `${Math.abs(offBy)}% ${offBy > 0 ? 'better' : 'worse'} than rated`;
  // Bars start at zero; the longest reading or expectation fills the row.
  const scale = Math.max(1, ...sorted.flatMap((e) => (usableIds.has(e.id) ? [entryMpg(e), e.expectedMpg] : [e.expectedMpg]))) * 1.02;

  return (
    <>
      <h2 className="ws-title" tabIndex={-1}>
        {title}
      </h2>
      <p role="status" aria-live="polite">
        {status()}
      </p>
      <div className="car-columns">
      <form className="stack" onSubmit={submit} noValidate aria-label="Add a fill-up">
        <h3>Add a fill-up</h3>
        <div className="fl-fields">
          <div className="field">
            <label htmlFor={dateId}>Date</label>
            <input
              id={dateId}
              className="input"
              type="date"
              max={todayIso()}
              value={date}
              aria-invalid={errors.date ? true : undefined}
              aria-describedby={errors.date ? `${dateId}-err` : undefined}
              onChange={(e) => setDate(e.target.value)}
            />
            {errors.date && (
              <span id={`${dateId}-err`} className="tm-error">
                {errors.date}
              </span>
            )}
          </div>
          <div className="field">
            <label htmlFor={milesId}>Miles driven</label>
            <input
              id={milesId}
              className="input"
              inputMode="decimal"
              autoComplete="off"
              value={miles}
              aria-invalid={errors.miles ? true : undefined}
              aria-describedby={errors.miles ? `${milesId}-err` : undefined}
              onChange={(e) => setMiles(e.target.value)}
            />
            {errors.miles && (
              <span id={`${milesId}-err`} className="tm-error">
                {errors.miles}
              </span>
            )}
          </div>
          <div className="field">
            <label htmlFor={amountId}>{unit === 'kWh' ? 'kWh added' : 'Gallons added'}</label>
            <input
              id={amountId}
              className="input"
              inputMode="decimal"
              autoComplete="off"
              value={amount}
              aria-invalid={errors.amount ? true : undefined}
              aria-describedby={errors.amount ? `${amountId}-err` : undefined}
              onChange={(e) => setAmount(e.target.value)}
            />
            {errors.amount && (
              <span id={`${amountId}-err`} className="tm-error">
                {errors.amount}
              </span>
            )}
          </div>
        </div>
        {errors.form && (
          <div className="alert danger" role="alert">
            {errors.form}
          </div>
        )}
        <div className="row wrap gap-sm">
          <button type="submit" className="btn primary">
            Add fill-up
          </button>
        </div>
        <p role="status" aria-live="polite" className="tm-saved">
          {message}
        </p>
        <p className="muted">
          Fill the tank (or charge), then note the miles since the last fill and what you added. After {MIN_LOG_ENTRIES} entries every estimate
          shifts to match your car, by up to {Math.round(MAX_CORRECTION * 100)}%. Entries stay on this device unless you sign in; then they sync with your account.
          {plugIn && ' Log only fill-ups where you drove on gas.'}
        </p>
      </form>

      <div className="stack">
        <div className="row between wrap gap-sm">
          <h3>Your fill-ups</h3>
          {sorted.length > 0 && <span className="muted">Line: what was expected</span>}
        </div>

      {sorted.length === 0 ? (
        <p className="muted">No entries yet. Your first fill-up goes here.</p>
      ) : (
        <ul className="fl-list" aria-label="Fuel log entries">
          {sorted.map((e) => {
            const ok = usableIds.has(e.id);
            const label = `${e.date}, ${fmtMiles(e.distanceMi)}`;
            return (
              <li key={e.id} className={`fl-entry${ok ? '' : ' left-out'}`}>
                <div className="fl-entry-main">
                  <strong className="fl-date">
                    <time dateTime={e.date}>{shortDate(e.date)}</time>
                    {e.kind === 'trip' && <span className="badge info">Trip</span>}
                  </strong>
                  <span className="muted">
                    {fmtMiles(e.distanceMi)}, {fmtAmount(e.amount)} {e.unit === 'kWh' ? 'kWh' : 'gal'}
                  </span>
                </div>
                <span className="fl-bar" aria-hidden>
                  <span style={{ width: `${(entryMpg(e) / scale) * 100}%` }} />
                  <i style={{ left: `${(e.expectedMpg / scale) * 100}%` }} />
                </span>
                <span className="fl-mpg">
                  <strong>{entryMpg(e).toFixed(1)}</strong>
                  <span className="sr-only">
                    {' '}
                    {MPG_NAME(e.unit)} (expected {Math.round(e.expectedMpg)})
                  </span>
                </span>
                <button type="button" className="btn ghost icon" aria-label={`Remove entry ${label}`} title="Remove" onClick={() => removeLogEntry(key, e.id)}>
                  <CloseIcon />
                </button>
                {!ok && <span className="fl-flag muted">Left out: too far from the estimate. Check the numbers.</span>}
              </li>
            );
          })}
        </ul>
      )}

      {sorted.length > 0 &&
        (confirming ? (
          <div className="row wrap gap-sm fl-confirm" role="group" aria-label="Confirm clearing the log">
            <span>Clear all {sorted.length} entries? The correction goes with them.</span>
            <button
              type="button"
              className="btn danger sm"
              onClick={() => {
                clearLog(key);
                setConfirming(false);
                setMessage('Log cleared.');
              }}
            >
              Yes, clear the log
            </button>
            <button type="button" className="btn ghost sm" onClick={() => setConfirming(false)}>
              Keep it
            </button>
          </div>
        ) : (
          <div className="row wrap gap-sm">
            <button type="button" className="btn ghost sm" onClick={() => setConfirming(true)}>
              Clear log
            </button>
          </div>
        ))}
      </div>
      </div>
    </>
  );
}

/** "Dec 19", with the year when it is not this one. */
const shortDate = (iso: string) => {
  const d = new Date(`${iso}T00:00:00`);
  const other = d.getFullYear() !== new Date().getFullYear();
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(other ? { year: 'numeric' as const } : {}) });
};
const fmtMiles = (n: number) => `${Number(n.toFixed(1)).toLocaleString('en-US')} mi`;
const fmtAmount = (n: number) => Number(n.toFixed(2)).toLocaleString('en-US');
