/**
 * The fuel log (personalization phase 4): fill-ups and trip-computer readings for the current car, kept on this device.
 * Three usable entries correct every estimate to how the car really does (fitted in `fitRealWorld`; the app store
 * re-applies it when the log changes). Each entry stores its baseline: the combined rating for a fill-up, the plan's
 * estimate for a logged drive.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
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

export function FuelLog({ vehicle, openRequest = 0 }: { vehicle: VehicleProfile; openRequest?: number }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDetailsElement>(null);
  const firstRef = useRef<HTMLInputElement>(null);
  const used = useOwnerData((s) => usableEntries(s.fuelLog[carKey(vehicle)]).length);
  const subtitle =
    used >= MIN_LOG_ENTRIES
      ? `${used} entries · estimates corrected`
      : used > 0
        ? `${MIN_LOG_ENTRIES - used} more to correct the estimates`
        : `Log ${MIN_LOG_ENTRIES} fill-ups to correct the estimates`;

  useEffect(() => {
    if (!openRequest) return;
    setOpen(true);
    const id = requestAnimationFrame(() => {
      const el = rootRef.current;
      // React may not have re-rendered it open yet, and nothing inside a closed <details> can take focus.
      if (el) el.open = true;
      if (el && typeof el.scrollIntoView === 'function') {
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
      }
      firstRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [openRequest]);

  return (
    <details ref={rootRef} className="owner-panel" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className="owner-panel-title">Fuel log</span>
        <span className="subtle">{subtitle}</span>
      </summary>
      {vehicle.powertrain === 'hydrogen' ? (
        <p className="muted">The fuel log isn’t available for hydrogen cars yet.</p>
      ) : (
        <LogBody key={carKey(vehicle)} vehicle={vehicle} firstRef={firstRef} />
      )}
    </details>
  );
}

function LogBody({ vehicle, firstRef }: { vehicle: VehicleProfile; firstRef: React.RefObject<HTMLInputElement | null> }) {
  const key = carKey(vehicle);
  const log = useOwnerData((s) => s.fuelLog[key]) ?? NO_ENTRIES;
  const addLogEntry = useOwnerData((s) => s.addLogEntry);
  const removeLogEntry = useOwnerData((s) => s.removeLogEntry);
  const clearLog = useOwnerData((s) => s.clearLog);

  const unit = logUnit(vehicle);
  const mpgName = MPG_NAME(unit);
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

  return (
    <div className="stack fl-body">
      <p className="muted">
        Fill the tank (or charge), note the miles since the last fill and what you added. Entries stay on this device.
        {plugIn && ' Log only fill-ups where you drove on gas.'}
      </p>

      <form className="stack" onSubmit={submit} noValidate aria-label="Add a fill-up">
        <div className="fl-fields">
          <div className="field">
            <label htmlFor={dateId}>Date</label>
            <input
              ref={firstRef}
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
            <label htmlFor={milesId}>Miles since the last fill</label>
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
      </form>

      <p className="fl-status" role="status" aria-live="polite">
        {status()}
      </p>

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
                  <span className="fl-date">
                    {e.date}
                    {e.kind === 'trip' && <span className="badge info">Trip</span>}
                  </span>
                  <span>
                    {fmtMiles(e.distanceMi)} · {fmtAmount(e.amount)} {e.unit === 'kWh' ? 'kWh' : 'gal'}
                  </span>
                  <span>
                    <strong>{entryMpg(e).toFixed(1)}</strong> {MPG_NAME(e.unit)} <span className="subtle">(expected {Math.round(e.expectedMpg)})</span>
                  </span>
                  {!ok && <span className="fl-flag subtle">Left out: too far from the estimate. Check the numbers.</span>}
                </div>
                <button type="button" className="btn ghost sm danger" aria-label={`Remove entry ${label}`} onClick={() => removeLogEntry(key, e.id)}>
                  Remove
                </button>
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
      <p className="subtle">
        The {mpgName} column compares each fill-up with your car’s combined rating (a logged drive, with its plan’s estimate). After {MIN_LOG_ENTRIES} entries, every estimate is
        corrected by up to {Math.round(MAX_CORRECTION * 100)}%.
      </p>
    </div>
  );
}

const fmtMiles = (n: number) => `${Number(n.toFixed(1)).toLocaleString('en-US')} mi`;
const fmtAmount = (n: number) => Number(n.toFixed(2)).toLocaleString('en-US');
