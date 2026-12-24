/** Manual entry for cars fueleconomy.gov doesn't list (imports, very old, modified). */
import { useId, useState } from 'react';
import { type ManualVehicleInput, buildManualProfile } from '../../engine/vehicleProfile';
import type { Drivetrain, Powertrain, TransmissionKind, VehicleClass, VehicleProfile } from '../../shared/types';
import { isMotorDriven, isPluggable } from '../../shared/powertrain';
import { CLASS_LABEL, DRIVETRAIN_LABEL, POWERTRAIN_LABEL, TRANSMISSION_LABEL, isElectricDrive } from './vehicleUi';

interface Props {
  prefill?: Partial<ManualVehicleInput>;
  onPick: (profile: VehicleProfile) => void;
  submitLabel?: string;
}

type Form = Record<
  | 'year'
  | 'make'
  | 'model'
  | 'trim'
  | 'gears'
  | 'cityMpg'
  | 'highwayMpg'
  | 'combinedMpg'
  | 'curbWeightLb'
  | 'horsepower'
  | 'displacementL'
  | 'cylinders'
  | 'evRangeMi'
  | 'batteryKwh',
  string
> & {
  powertrain: Powertrain;
  transmission: TransmissionKind;
  drivetrain: Drivetrain;
  vehicleClass: VehicleClass;
  turbo: boolean;
  startStop: boolean;
};

const str = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? '' : String(n));
const THIS_YEAR = new Date().getFullYear();

/** An engine-driven car can't be "single-speed"; that value only belongs to motor-driven cars (EV, fuel cell, extended-range EV). */
const sanitizeTransmission = (powertrain: Powertrain, t: TransmissionKind): TransmissionKind =>
  isMotorDriven(powertrain) ? 'single-speed' : t === 'single-speed' ? 'automatic' : t;

function initialForm(p?: Partial<ManualVehicleInput>): Form {
  return {
    year: str(p?.year),
    make: p?.make ?? '',
    model: p?.model ?? '',
    trim: p?.trim ?? '',
    gears: str(p?.gears),
    cityMpg: str(p?.cityMpg),
    highwayMpg: str(p?.highwayMpg),
    combinedMpg: str(p?.combinedMpg),
    curbWeightLb: str(p?.curbWeightLb),
    horsepower: str(p?.horsepower ? Math.round(p.horsepower) : undefined),
    displacementL: str(p?.displacementL),
    cylinders: str(p?.cylinders),
    evRangeMi: str(p?.evRangeMi),
    batteryKwh: str(p?.batteryKwh),
    powertrain: p?.powertrain ?? 'gas',
    transmission: sanitizeTransmission(p?.powertrain ?? 'gas', p?.transmission ?? 'automatic'),
    drivetrain: p?.drivetrain ?? 'fwd',
    vehicleClass: p?.vehicleClass ?? 'midsize',
    turbo: Boolean(p?.turbo),
    startStop: Boolean(p?.startStop),
  };
}

type Errors = Partial<Record<keyof Form, string>>;

const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase();
/** Does the form still describe the car a VIN decode pre-filled? */
const sameCar = (p: Partial<ManualVehicleInput>, f: Form) =>
  String(p.year ?? '') === f.year.trim() && norm(p.make) === norm(f.make) && norm(p.model) === norm(f.model);

function validate(f: Form): Errors {
  const e: Errors = {};
  const year = Number(f.year);
  if (!f.year) e.year = 'Required';
  else if (!Number.isInteger(year) || year < 1950 || year > THIS_YEAR + 2) e.year = `Enter a year from 1950 to ${THIS_YEAR + 2}`;
  if (!f.make.trim()) e.make = 'Required';
  if (!f.model.trim()) e.model = 'Required';
  const electric = isElectricDrive(f.powertrain);
  const motorDriven = isMotorDriven(f.powertrain);
  const pluggable = isPluggable(f.powertrain);
  // Only check fields the form currently shows; a hidden field's error would be invisible and block submit.
  const check = (k: keyof Form, min: number, max: number, label: string, integer = false) => {
    const raw = f[k];
    if (typeof raw !== 'string' || raw === '') return;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
      e[k] = `${label} must be ${integer ? 'a whole number ' : ''}between ${min.toLocaleString('en-US')} and ${max.toLocaleString('en-US')}`;
    }
  };
  check('cityMpg', 1, 250, 'City');
  check('highwayMpg', 1, 250, 'Highway');
  check('combinedMpg', 1, 250, 'Combined');
  check('curbWeightLb', 800, 12000, 'Weight');
  check('horsepower', 20, 2000, 'Horsepower');
  if (!electric) {
    check('displacementL', 0.3, 10, 'Engine size');
    check('cylinders', 1, 16, 'Cylinders', true);
    if (f.transmission !== 'cvt' && !motorDriven) check('gears', 1, 12, 'Gears', true);
  }
  if (pluggable) {
    check('evRangeMi', 1, 600, 'Range');
    check('batteryKwh', 1, 250, 'Battery');
  }
  return e;
}

export function ManualEntry({ prefill, onPick, submitLabel = 'Model my car' }: Props) {
  const [form, setForm] = useState<Form>(() => initialForm(prefill));
  const [errors, setErrors] = useState<Errors>({});
  const [submitError, setSubmitError] = useState<string | undefined>();
  // `electric`: no engine at all (EV, fuel cell). `motorDriven` adds extended-range EVs: an engine, but no gears.
  const electric = isElectricDrive(form.powertrain);
  const motorDriven = isMotorDriven(form.powertrain);
  const pluggable = isPluggable(form.powertrain);
  const unit = electric ? 'MPGe' : 'MPG';

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const errs = validate(form);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const num = (s: string) => (s === '' ? undefined : Number(s));
    const input: ManualVehicleInput = {
      year: Number(form.year),
      make: form.make.trim(),
      model: form.model.trim(),
      trim: form.trim.trim() || undefined,
      powertrain: form.powertrain,
      transmission: sanitizeTransmission(form.powertrain, form.transmission),
      gears: motorDriven ? 1 : form.transmission === 'cvt' ? undefined : num(form.gears),
      drivetrain: form.drivetrain,
      vehicleClass: form.vehicleClass,
      cityMpg: num(form.cityMpg),
      highwayMpg: num(form.highwayMpg),
      combinedMpg: num(form.combinedMpg),
      curbWeightLb: num(form.curbWeightLb),
      horsepower: num(form.horsepower),
      displacementL: electric ? undefined : num(form.displacementL),
      cylinders: electric ? undefined : num(form.cylinders),
      turbo: !motorDriven && form.turbo,
      startStop: !motorDriven && form.startStop,
      evRangeMi: pluggable ? num(form.evRangeMi) : undefined,
      batteryKwh: pluggable ? num(form.batteryKwh) : undefined,
      // Keep the VIN only while the form still describes the decoded car.
      vin: prefill?.vin && sameCar(prefill, form) ? prefill.vin : undefined,
    };
    try {
      setSubmitError(undefined);
      onPick(buildManualProfile(input));
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Could not model this car.');
    }
  };

  return (
    <form className="stack" onSubmit={submit} noValidate>
      {prefill?.vin && (
        <div className="alert info">
          Pre-filled from VIN {prefill.vin}. Check the details, and add your MPG if you know it.
        </div>
      )}
      <div className="vp-form-grid">
        <TextField label="Year" value={form.year} error={errors.year} inputMode="numeric" onChange={(v) => set('year', v.replace(/\D/g, '').slice(0, 4))} required />
        <TextField label="Make" value={form.make} error={errors.make} onChange={(v) => set('make', v)} required autoComplete="off" />
        <TextField label="Model" value={form.model} error={errors.model} onChange={(v) => set('model', v)} required autoComplete="off" />
        <TextField label="Trim (optional)" value={form.trim} onChange={(v) => set('trim', v)} autoComplete="off" />

        <SelectField
          label="Powertrain"
          value={form.powertrain}
          options={POWERTRAIN_LABEL}
          onChange={(v) => {
            const powertrain = v as Powertrain;
            setForm((f) => ({ ...f, powertrain, transmission: sanitizeTransmission(powertrain, f.transmission) }));
          }}
        />
        {!motorDriven && (
          <SelectField
            label="Transmission"
            value={form.transmission}
            options={Object.fromEntries(Object.entries(TRANSMISSION_LABEL).filter(([k]) => k !== 'single-speed'))}
            onChange={(v) => set('transmission', v as TransmissionKind)}
          />
        )}
        {!motorDriven && form.transmission !== 'cvt' && (
          <TextField label="Gears (optional)" value={form.gears} error={errors.gears} inputMode="numeric" onChange={(v) => set('gears', v)} />
        )}
        <SelectField label="Drive" value={form.drivetrain} options={DRIVETRAIN_LABEL} onChange={(v) => set('drivetrain', v as Drivetrain)} />
        <SelectField label="Body type" value={form.vehicleClass} options={CLASS_LABEL} onChange={(v) => set('vehicleClass', v as VehicleClass)} />
      </div>

      <fieldset className="vp-fieldset">
        <legend className="label">Ratings, if you know them</legend>
        <p className="subtle">Leave blank and we'll estimate them from the physics. Real numbers make the advice sharper.</p>
        <div className="vp-form-grid">
          <TextField label={`City ${unit}`} value={form.cityMpg} error={errors.cityMpg} inputMode="decimal" onChange={(v) => set('cityMpg', v)} />
          <TextField label={`Highway ${unit}`} value={form.highwayMpg} error={errors.highwayMpg} inputMode="decimal" onChange={(v) => set('highwayMpg', v)} />
          <TextField label={`Combined ${unit}`} value={form.combinedMpg} error={errors.combinedMpg} inputMode="decimal" onChange={(v) => set('combinedMpg', v)} />
        </div>
      </fieldset>

      <fieldset className="vp-fieldset">
        <legend className="label">Specs (optional)</legend>
        <div className="vp-form-grid">
          <TextField label="Curb weight (lb)" value={form.curbWeightLb} error={errors.curbWeightLb} inputMode="numeric" onChange={(v) => set('curbWeightLb', v)} />
          <TextField label="Horsepower" value={form.horsepower} error={errors.horsepower} inputMode="numeric" onChange={(v) => set('horsepower', v)} />
          {!electric && (
            <>
              <TextField label="Engine size (L)" value={form.displacementL} error={errors.displacementL} inputMode="decimal" onChange={(v) => set('displacementL', v)} />
              <TextField label="Cylinders" value={form.cylinders} error={errors.cylinders} inputMode="numeric" onChange={(v) => set('cylinders', v)} />
            </>
          )}
          {pluggable && (
            <>
              <TextField label="Electric range (mi)" value={form.evRangeMi} error={errors.evRangeMi} inputMode="numeric" onChange={(v) => set('evRangeMi', v)} />
              <TextField label="Battery (kWh)" value={form.batteryKwh} error={errors.batteryKwh} inputMode="decimal" onChange={(v) => set('batteryKwh', v)} />
            </>
          )}
        </div>
        {!motorDriven && (
          <div className="row wrap gap-md">
            <label className="row gap-sm toggle">
              <input type="checkbox" checked={form.turbo} onChange={(e) => set('turbo', e.target.checked)} />
              <span>Turbocharged</span>
            </label>
            <label className="row gap-sm toggle">
              <input type="checkbox" checked={form.startStop} onChange={(e) => set('startStop', e.target.checked)} />
              <span>Auto start-stop</span>
            </label>
          </div>
        )}
      </fieldset>

      {Object.keys(errors).length > 0 && (
        <div className="alert danger" role="alert">
          Fix the highlighted fields to continue.
        </div>
      )}
      {submitError && (
        <div className="alert danger" role="alert">
          {submitError}
        </div>
      )}
      <div className="row">
        <button type="submit" className="btn primary">
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

function TextField({
  label,
  value,
  onChange,
  error,
  required,
  inputMode,
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
  required?: boolean;
  inputMode?: 'numeric' | 'decimal' | 'text';
  autoComplete?: string;
}) {
  const id = useId();
  const errId = useId();
  return (
    <div className="field">
      <label htmlFor={id}>
        {label}
        {required && <span aria-hidden> *</span>}
      </label>
      <input
        id={id}
        className="input"
        value={value}
        inputMode={inputMode}
        autoComplete={autoComplete}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errId : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {error && (
        <span id={errId} className="vp-field-error">
          {error}
        </span>
      )}
    </div>
  );
}

function SelectField({ label, value, options, onChange }: { label: string; value: string; options: Record<string, string>; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        {Object.entries(options).map(([k, l]) => (
          <option key={k} value={k}>
            {l}
          </option>
        ))}
      </select>
    </div>
  );
}
