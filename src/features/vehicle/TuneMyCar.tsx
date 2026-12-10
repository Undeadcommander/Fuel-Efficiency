/**
 * "Tune for my car" (personalization phase 4): the owner's optional answers (weight, horsepower, which driver
 * features the car has, tires). Saved per car on this device through `useOwnerData`; the app store re-applies them to
 * the car on screen. Blank / "Not sure" means not answered, and only typed numbers count as the owner's.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { canRetune, carKey, estimatesFor } from '../../engine/vehicleData/tuning';
import { isMotorDriven, isPlugInGasElectric } from '../../shared/powertrain';
import type { OwnerTuning, VehicleProfile } from '../../shared/types';
import { unsavedNote, useOwnerData } from '../../state/ownerData';
import './TuneMyCar.css';

const WEIGHT_RANGE = [800, 26_000] as const;
const POWER_RANGE = [20, 2_500] as const;

type Tri = '' | 'yes' | 'no';
type BoolKey = 'ecoMode' | 'sportMode' | 'manualShift' | 'adaptiveCruise' | 'ecoCoasting' | 'chargeHold' | 'autoHold';

const REGEN_OPTIONS: Array<[string, string]> = [
  ['', 'Not sure'],
  ['none', 'None'],
  ['fixed', 'Fixed (one strength)'],
  ['levels', 'Adjustable levels or paddles'],
  ['one-pedal', 'One-pedal mode'],
];
const TIRE_OPTIONS: Array<[string, string]> = [
  ['', 'Not sure / stock tires'],
  ['winter', 'Winter tires'],
  ['all-terrain', 'All-terrain tires'],
];

const toTri = (b: boolean | undefined): Tri => (b === undefined ? '' : b ? 'yes' : 'no');
const fromTri = (t: Tri): boolean | undefined => (t === '' ? undefined : t === 'yes');
const num = (n: number | undefined) => (n === undefined ? '' : String(n));
const fmt = (n: number) => n.toLocaleString('en-US');

/** Parses what was typed. Blank is "not answered"; anything else must be a number in range. */
function parseField(text: string, [lo, hi]: readonly [number, number], unit: string): { value?: number; error?: string } {
  const t = text.trim().replace(/,/g, '');
  if (!t) return {};
  const n = Number(t);
  if (!Number.isFinite(n)) return { error: `Enter a number between ${fmt(lo)} and ${fmt(hi)} ${unit}, or leave it blank.` };
  if (n < lo || n > hi) return { error: `Enter a value between ${fmt(lo)} and ${fmt(hi)} ${unit}, or leave it blank.` };
  return { value: n };
}

interface Props {
  vehicle: VehicleProfile;
  /** Changes each time something asks for the panel to open and take focus (the vehicle card's prompt). */
  openRequest?: number;
}

export function TuneMyCar({ vehicle, openRequest = 0 }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDetailsElement>(null);
  const firstRef = useRef<HTMLInputElement>(null);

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
      // A saved car that can't be rebuilt has the weight field disabled: start at the first question instead.
      const first = firstRef.current && !firstRef.current.disabled ? firstRef.current : el?.querySelector<HTMLElement>('select');
      first?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [openRequest]);

  const key = carKey(vehicle);
  return (
    <details ref={rootRef} className="owner-panel" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className="owner-panel-title">Tune for my car</span>
        <span className="subtle">Optional: weight, power, features, tires</span>
      </summary>
      {/* Remounted per car so the form always shows that car's stored answers. */}
      <TuneForm key={key} vehicle={vehicle} carId={key} firstRef={firstRef} />
    </details>
  );
}

function TuneForm({ vehicle, carId, firstRef }: { vehicle: VehicleProfile; carId: string; firstRef: React.RefObject<HTMLInputElement | null> }) {
  const stored = useOwnerData((s) => s.tuning[carId]);
  const saveTuning = useOwnerData((s) => s.saveTuning);
  const ids = { weight: useId(), power: useId(), weightErr: useId(), powerErr: useId() };

  const [weight, setWeight] = useState(num(stored?.curbWeightLb));
  const [power, setPower] = useState(num(stored?.horsepower));
  const [regen, setRegen] = useState<string>(stored?.regen ?? '');
  const [tires, setTires] = useState<string>(stored?.tires ?? '');
  const [flags, setFlags] = useState<Record<BoolKey, Tri>>({
    ecoMode: toTri(stored?.ecoMode),
    sportMode: toTri(stored?.sportMode),
    manualShift: toTri(stored?.manualShift),
    adaptiveCruise: toTri(stored?.adaptiveCruise),
    ecoCoasting: toTri(stored?.ecoCoasting),
    chargeHold: toTri(stored?.chargeHold),
    autoHold: toTri(stored?.autoHold),
  });
  const [errors, setErrors] = useState<{ weight?: string; power?: string }>({});
  const [message, setMessage] = useState('');

  const retune = canRetune(vehicle);
  const estimate = useMemo(() => estimatesFor(vehicle), [vehicle]);
  const motor = isMotorDriven(vehicle.powertrain);
  const showManualShift = vehicle.transmission !== 'manual' && vehicle.transmission !== 'single-speed';

  const setFlag = (k: BoolKey, v: Tri) => {
    setFlags((f) => ({ ...f, [k]: v }));
    setMessage('');
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const w = retune ? parseField(weight, WEIGHT_RANGE, 'lb') : { value: stored?.curbWeightLb };
    const p = retune ? parseField(power, POWER_RANGE, 'hp') : { value: stored?.horsepower };
    if (w.error || p.error) {
      setErrors({ weight: w.error, power: p.error });
      setMessage('');
      return;
    }
    setErrors({});
    const answers: OwnerTuning = {
      curbWeightLb: w.value,
      horsepower: p.value,
      regen: vehicle.regenCapable ? ((regen || undefined) as OwnerTuning['regen']) : stored?.regen,
      tires: (tires || undefined) as OwnerTuning['tires'],
    };
    for (const k of Object.keys(flags) as BoolKey[]) answers[k] = fromTri(flags[k]);
    saveTuning(carId, answers);
    setMessage(`Saved. Your answers are used for this car on this device.${unsavedNote()}`);
  };

  const clear = () => {
    saveTuning(carId, undefined);
    setWeight('');
    setPower('');
    setRegen('');
    setTires('');
    setFlags({ ecoMode: '', sportMode: '', manualShift: '', adaptiveCruise: '', ecoCoasting: '', chargeHold: '', autoHold: '' });
    setErrors({});
    setMessage('Answers cleared.');
  };

  const tri = (k: BoolKey, label: string, hint?: string) => (
    <TriField key={k} label={label} hint={hint} value={flags[k]} onChange={(v) => setFlag(k, v)} />
  );

  return (
    <form className="stack tm-form" onSubmit={save} noValidate aria-label="Tune for my car">
      <p className="muted">Answer what you know and skip the rest. Every field is optional.</p>

      <fieldset className="tm-group">
        <legend>Weight and power</legend>
        {!retune && <p className="subtle">Weight and horsepower can’t be applied to this saved car. Pick it again to use them.</p>}
        <div className="grid-2 tm-numbers">
          <div className="field">
            <label htmlFor={ids.weight}>Curb weight (lb)</label>
            <input
              ref={firstRef}
              id={ids.weight}
              className="input"
              inputMode="numeric"
              autoComplete="off"
              disabled={!retune}
              placeholder={fmt(estimate.curbWeightLb)}
              value={weight}
              aria-invalid={errors.weight ? true : undefined}
              aria-describedby={errors.weight ? ids.weightErr : undefined}
              onChange={(e) => {
                setWeight(e.target.value);
                setMessage('');
              }}
            />
            <span className="subtle">Estimate: {fmt(estimate.curbWeightLb)} lb. Door-jamb sticker or owner’s manual, without driver.</span>
            {errors.weight && (
              <span id={ids.weightErr} className="tm-error">
                {errors.weight}
              </span>
            )}
          </div>
          <div className="field">
            <label htmlFor={ids.power}>Horsepower (hp)</label>
            <input
              id={ids.power}
              className="input"
              inputMode="numeric"
              autoComplete="off"
              disabled={!retune}
              placeholder={fmt(estimate.horsepower)}
              value={power}
              aria-invalid={errors.power ? true : undefined}
              aria-describedby={errors.power ? ids.powerErr : undefined}
              onChange={(e) => {
                setPower(e.target.value);
                setMessage('');
              }}
            />
            <span className="subtle">Estimate: {fmt(estimate.horsepower)} hp. Peak system power for hybrids and EVs.</span>
            {errors.power && (
              <span id={ids.powerErr} className="tm-error">
                {errors.power}
              </span>
            )}
          </div>
        </div>
      </fieldset>

      <fieldset className="tm-group">
        <legend>What your car has</legend>
        <div className="tm-features">
          {vehicle.regenCapable && (
            <SelectField
              label="Regenerative braking"
              value={regen}
              options={REGEN_OPTIONS}
              onChange={(v) => {
                setRegen(v);
                setMessage('');
              }}
            />
          )}
          {tri('ecoMode', 'Eco drive mode')}
          {tri('sportMode', 'Sport drive mode')}
          {showManualShift && tri('manualShift', 'Manual gear selection', 'Paddles or a +/- gate')}
          {tri('adaptiveCruise', 'Adaptive cruise control')}
          {!motor && tri('ecoCoasting', 'Eco-coasting (“sailing”)', 'The engine disconnects when you lift off')}
          {isPlugInGasElectric(vehicle.powertrain) && tri('chargeHold', 'Battery hold or save mode')}
          {tri('autoHold', 'Auto Hold', 'Holds the car at a stop without the brake pedal')}
        </div>
      </fieldset>

      <fieldset className="tm-group">
        <legend>Tires</legend>
        <SelectField
          label="Tires on the car now"
          value={tires}
          options={TIRE_OPTIONS}
          onChange={(v) => {
            setTires(v);
            setMessage('');
          }}
        />
      </fieldset>

      <div className="row wrap gap-sm">
        <button type="submit" className="btn primary">
          Save
        </button>
        <button type="button" className="btn ghost" onClick={clear}>
          Clear my answers
        </button>
      </div>
      <p role="status" aria-live="polite" className="tm-saved">
        {message}
      </p>
      <p className="subtle">
        Your answers raise how closely the advice fits your car and turn “If your car has…” tips into direct instructions. They stay on this device.
      </p>
    </form>
  );
}

function SelectField({ label, value, options, onChange }: { label: string; value: string; options: Array<[string, string]>; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </div>
  );
}

function TriField({ label, hint, value, onChange }: { label: string; hint?: string; value: Tri; onChange: (v: Tri) => void }) {
  const id = useId();
  const hintId = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="select" value={value} aria-describedby={hint ? hintId : undefined} onChange={(e) => onChange(e.target.value as Tri)}>
        <option value="">Not sure</option>
        <option value="yes">Yes</option>
        <option value="no">No</option>
      </select>
      {hint && (
        <span id={hintId} className="subtle">
          {hint}
        </span>
      )}
    </div>
  );
}
