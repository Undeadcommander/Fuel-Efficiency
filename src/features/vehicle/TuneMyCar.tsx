/**
 * "Tune for my car" (personalization phase 4): the owner's optional answers (weight, horsepower, which driver
 * features the car has, tires). Saved per car on this device through `useOwnerData`; the app store re-applies them to
 * the car on screen. Blank / "Not sure" means not answered, and only typed numbers count as the owner's.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type SpecSource, canRetune, carKey, estimatesFor } from '../../engine/vehicleData/tuning';
import { isPlugInGasElectric } from '../../shared/powertrain';
import type { OwnerTuning, VehicleProfile } from '../../shared/types';
import { RadioSeg } from '../../shell/RadioSeg';
import { unsavedNote, useOwnerData } from '../../state/ownerData';
import './TuneMyCar.css';

const WEIGHT_RANGE = [800, 26_000] as const;
const POWER_RANGE = [20, 2_500] as const;

type Tri = '' | 'yes' | 'no';
type BoolKey = 'ecoMode' | 'sportMode' | 'manualShift' | 'adaptiveCruise' | 'chargeHold' | 'autoHold';

const REGEN_OPTIONS: Array<[string, string]> = [
  ['', 'Not sure'],
  ['none', 'None'],
  ['fixed', 'Fixed (one strength)'],
  ['levels', 'Adjustable levels or paddles'],
  ['one-pedal', 'One-pedal mode'],
];
const TIRE_OPTIONS: Array<[string, string]> = [
  ['', 'Not sure / stock tires'],
  ['all-season', 'All-season tires'],
  ['performance', 'Performance (summer) tires'],
  ['winter', 'Winter tires'],
  ['all-terrain', 'All-terrain tires'],
];

const toTri = (b: boolean | undefined): Tri => (b === undefined ? '' : b ? 'yes' : 'no');
const fromTri = (t: Tri): boolean | undefined => (t === '' ? undefined : t === 'yes');
const num = (n: number | undefined) => (n === undefined ? '' : String(n));
const fmt = (n: number) => n.toLocaleString('en-US');
const isDatabaseSource = (s: SpecSource): s is 'epa' | 'vin' => s === 'epa' || s === 'vin';

function databaseName(s: 'epa' | 'vin'): string {
  return s === 'vin' ? 'NHTSA VIN database' : 'EPA database (fueleconomy.gov)';
}

function sourceBadge(source: SpecSource, hasOverride: boolean): { text: string; tone: string } {
  if (hasOverride) return { text: 'Your override', tone: 'eco' };
  if (source === 'vin') return { text: 'From VIN database', tone: 'info' };
  if (source === 'epa') return { text: 'From EPA database', tone: 'info' };
  if (source === 'owner') return { text: 'Your entry', tone: 'eco' };
  return { text: 'Estimated', tone: '' };
}

function specHelper(kind: 'weight' | 'power', value: number, source: SpecSource, hasOverride: boolean): string {
  const formatted = kind === 'weight' ? `${fmt(value)} lb` : `${fmt(value)} hp`;
  const tip =
    kind === 'weight'
      ? 'Door-jamb sticker or owner’s manual, without driver.'
      : 'Peak system power for hybrids and EVs.';
  if (isDatabaseSource(source)) {
    const db = databaseName(source);
    if (hasOverride) return `Overriding the ${formatted} value from the ${db}. Leave blank and save to use it again.`;
    return `Pulled from the ${db} (${formatted}).`;
  }
  if (source === 'owner') {
    return hasOverride ? `Overriding your ${formatted} manual entry. ${tip}` : `Entered manually: ${formatted}. ${tip}`;
  }
  return `Estimated at ${formatted} (not in our vehicle databases). ${tip}`;
}

type ConfirmField = 'weight' | 'power';

/** Parses what was typed. Blank is "not answered"; anything else must be a number in range. */
function parseField(text: string, [lo, hi]: readonly [number, number], unit: string): { value?: number; error?: string } {
  const t = text.trim().replace(/,/g, '');
  if (!t) return {};
  const n = Number(t);
  if (!Number.isFinite(n)) return { error: `Enter a number between ${fmt(lo)} and ${fmt(hi)} ${unit}, or leave it blank.` };
  if (n < lo || n > hi) return { error: `Enter a value between ${fmt(lo)} and ${fmt(hi)} ${unit}, or leave it blank.` };
  return { value: n };
}

export function TuneMyCar({ vehicle }: { vehicle: VehicleProfile }) {
  const key = carKey(vehicle);
  // Remounted per car so the form always shows that car's stored answers.
  return <TuneForm key={key} vehicle={vehicle} carId={key} />;
}

function TuneForm({ vehicle, carId }: { vehicle: VehicleProfile; carId: string }) {
  const stored = useOwnerData((s) => s.tuning[carId]);
  const saveTuning = useOwnerData((s) => s.saveTuning);
  const ids = {
    title: useId(),
    weight: useId(),
    power: useId(),
    weightErr: useId(),
    powerErr: useId(),
    tires: useId(),
    dialogTitle: useId(),
    dialogBody: useId(),
  };
  const firstRef = useRef<HTMLInputElement>(null);
  const powerRef = useRef<HTMLInputElement>(null);
  const keepBtnRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const [weight, setWeight] = useState(num(stored?.curbWeightLb));
  const [power, setPower] = useState(num(stored?.horsepower));
  const [unlocked, setUnlocked] = useState<{ weight: boolean; power: boolean }>({
    weight: stored?.curbWeightLb !== undefined,
    power: stored?.horsepower !== undefined,
  });
  const [confirmField, setConfirmField] = useState<ConfirmField | null>(null);
  const [regen, setRegen] = useState<string>(stored?.regen ?? '');
  const [tires, setTires] = useState<string>(stored?.tires ?? '');
  const [flags, setFlags] = useState<Record<BoolKey, Tri>>({
    ecoMode: toTri(stored?.ecoMode),
    sportMode: toTri(stored?.sportMode),
    manualShift: toTri(stored?.manualShift),
    adaptiveCruise: toTri(stored?.adaptiveCruise),
    chargeHold: toTri(stored?.chargeHold),
    autoHold: toTri(stored?.autoHold),
  });
  const [errors, setErrors] = useState<{ weight?: string; power?: string }>({});
  const [message, setMessage] = useState('');

  const retune = canRetune(vehicle);
  const estimate = useMemo(() => estimatesFor(vehicle), [vehicle]);
  const showManualShift = vehicle.transmission !== 'manual' && vehicle.transmission !== 'single-speed';
  const weightLocked = retune && isDatabaseSource(estimate.weightSource) && !unlocked.weight;
  const powerLocked = retune && isDatabaseSource(estimate.powerSource) && !unlocked.power;

  useEffect(() => {
    if (!confirmField) return;
    keepBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setConfirmField(null);
        returnFocusRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [confirmField]);

  const askUnlock = (field: ConfirmField, trigger?: HTMLElement | null) => {
    returnFocusRef.current = trigger ?? (document.activeElement as HTMLElement | null);
    setConfirmField(field);
  };

  const cancelUnlock = () => {
    setConfirmField(null);
    returnFocusRef.current?.focus();
  };

  const confirmUnlock = () => {
    const field = confirmField;
    if (!field) return;
    setUnlocked((u) => ({ ...u, [field]: true }));
    setConfirmField(null);
    requestAnimationFrame(() => {
      const target = field === 'weight' ? firstRef.current : powerRef.current;
      target?.focus();
    });
  };

  const setFlag = (k: BoolKey, v: Tri) => {
    setFlags((f) => ({ ...f, [k]: v }));
    setMessage('');
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const w = retune && !weightLocked ? parseField(weight, WEIGHT_RANGE, 'lb') : { value: weightLocked ? undefined : stored?.curbWeightLb };
    const p = retune && !powerLocked ? parseField(power, POWER_RANGE, 'hp') : { value: powerLocked ? undefined : stored?.horsepower };
    if (w.error || p.error) {
      setErrors({ weight: w.error, power: p.error });
      setMessage('');
      return;
    }
    setErrors({});
    if (w.value === undefined && isDatabaseSource(estimate.weightSource)) setUnlocked((u) => ({ ...u, weight: false }));
    if (p.value === undefined && isDatabaseSource(estimate.powerSource)) setUnlocked((u) => ({ ...u, power: false }));
    const answers: OwnerTuning = {
      curbWeightLb: w.value,
      horsepower: p.value,
      regen: vehicle.regenCapable ? ((regen || undefined) as OwnerTuning['regen']) : stored?.regen,
      tires: (tires || undefined) as OwnerTuning['tires'],
    };
    for (const k of Object.keys(flags) as BoolKey[]) answers[k] = fromTri(flags[k]);
    saveTuning(carId, answers);
    setMessage(`Saved. Your answers are used for this car.${unsavedNote()}`);
  };

  const clear = () => {
    saveTuning(carId, undefined);
    setWeight('');
    setPower('');
    setUnlocked({ weight: false, power: false });
    setConfirmField(null);
    setRegen('');
    setTires('');
    setFlags({ ecoMode: '', sportMode: '', manualShift: '', adaptiveCruise: '', chargeHold: '', autoHold: '' });
    setErrors({});
    setMessage('Answers cleared.');
  };

  const features: Array<[BoolKey, string, string?]> = [
    ['ecoMode', 'Eco drive mode', 'A button or drive-mode setting'],
    ['sportMode', 'Sport drive mode', 'Holds gears longer'],
    ...(showManualShift ? ([['manualShift', 'Manual gear selection', 'Paddles or a +/- gate']] as Array<[BoolKey, string, string?]>) : []),
    ['adaptiveCruise', 'Adaptive cruise control', 'Keeps a gap to the car ahead'],
    ...(isPlugInGasElectric(vehicle.powertrain) ? ([['chargeHold', 'Battery hold or save mode']] as Array<[BoolKey, string, string?]>) : []),
    ['autoHold', 'Auto Hold', 'Stays stopped without the pedal'],
  ];
  const answered =
    (weightLocked || weight.trim() ? 1 : 0) + (powerLocked || power.trim() ? 1 : 0) + (tires ? 1 : 0) + (vehicle.regenCapable && regen ? 1 : 0) + features.filter(([k]) => flags[k]).length;
  const questions = 3 + (vehicle.regenCapable ? 1 : 0) + features.length;
  const tri = (k: BoolKey, label: string, hint?: string) => (
    <TriField key={k} label={label} hint={hint} value={flags[k]} onChange={(v) => setFlag(k, v)} />
  );

  return (
    <form className="tm-form" onSubmit={save} noValidate aria-labelledby={ids.title}>
      <div className="tm-head">
        <h2 id={ids.title} className="ws-title" tabIndex={-1}>
          Tune for my car
        </h2>
        <p className="muted">
          Answer what you know and skip the rest. {answered} of {questions} answered.
        </p>
      </div>

      <fieldset className="tm-group tm-numbers-group">
        <legend>Weight and power</legend>
        {!retune && <p className="subtle">Weight and horsepower can’t be applied to this saved car. Pick it again to use them.</p>}
        <div className="grid-2 tm-numbers">
          <div className="field">
            <div className="tm-label-row">
              <label htmlFor={ids.weight}>Curb weight (lb)</label>
              <SourcePill source={estimate.weightSource} hasOverride={stored?.curbWeightLb !== undefined} />
            </div>
            <div className="tm-input-row">
              <input
                ref={firstRef}
                id={ids.weight}
                className={`input ${weightLocked ? 'tm-input-locked' : ''}`}
                inputMode="numeric"
                autoComplete="off"
                disabled={!retune}
                readOnly={weightLocked}
                placeholder={fmt(estimate.curbWeightLb)}
                value={weightLocked ? fmt(estimate.curbWeightLb) : weight}
                aria-invalid={errors.weight ? true : undefined}
                aria-describedby={errors.weight ? ids.weightErr : undefined}
                onClick={weightLocked ? (e) => askUnlock('weight', e.currentTarget) : undefined}
                onKeyDown={
                  weightLocked
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Backspace' || (e.key.length === 1 && !e.ctrlKey && !e.metaKey)) {
                          e.preventDefault();
                          askUnlock('weight', e.currentTarget);
                        }
                      }
                    : undefined
                }
                onChange={(e) => {
                  if (weightLocked) return;
                  setWeight(e.target.value);
                  setMessage('');
                }}
              />
              {weightLocked && (
                <button
                  type="button"
                  className="btn sm tm-override-btn"
                  aria-label="Override curb weight from database"
                  onClick={(e) => askUnlock('weight', e.currentTarget)}
                >
                  Override…
                </button>
              )}
            </div>
            <span className="subtle">{specHelper('weight', estimate.curbWeightLb, estimate.weightSource, stored?.curbWeightLb !== undefined)}</span>
            {errors.weight && (
              <span id={ids.weightErr} className="tm-error">
                {errors.weight}
              </span>
            )}
          </div>
          <div className="field">
            <div className="tm-label-row">
              <label htmlFor={ids.power}>Horsepower (hp)</label>
              <SourcePill source={estimate.powerSource} hasOverride={stored?.horsepower !== undefined} />
            </div>
            <div className="tm-input-row">
              <input
                ref={powerRef}
                id={ids.power}
                className={`input ${powerLocked ? 'tm-input-locked' : ''}`}
                inputMode="numeric"
                autoComplete="off"
                disabled={!retune}
                readOnly={powerLocked}
                placeholder={fmt(estimate.horsepower)}
                value={powerLocked ? fmt(estimate.horsepower) : power}
                aria-invalid={errors.power ? true : undefined}
                aria-describedby={errors.power ? ids.powerErr : undefined}
                onClick={powerLocked ? (e) => askUnlock('power', e.currentTarget) : undefined}
                onKeyDown={
                  powerLocked
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Backspace' || (e.key.length === 1 && !e.ctrlKey && !e.metaKey)) {
                          e.preventDefault();
                          askUnlock('power', e.currentTarget);
                        }
                      }
                    : undefined
                }
                onChange={(e) => {
                  if (powerLocked) return;
                  setPower(e.target.value);
                  setMessage('');
                }}
              />
              {powerLocked && (
                <button
                  type="button"
                  className="btn sm tm-override-btn"
                  aria-label="Override horsepower from database"
                  onClick={(e) => askUnlock('power', e.currentTarget)}
                >
                  Override…
                </button>
              )}
            </div>
            <span className="subtle">{specHelper('power', estimate.horsepower, estimate.powerSource, stored?.horsepower !== undefined)}</span>
            {errors.power && (
              <span id={ids.powerErr} className="tm-error">
                {errors.power}
              </span>
            )}
          </div>
        </div>
      </fieldset>

      <fieldset className="tm-group tm-has">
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
          {features.map(([k, label, hint]) => tri(k, label, hint))}
        </div>
      </fieldset>

      <fieldset className="tm-group tm-tires">
        <legend>Tires on the car now</legend>
        <div>
          {TIRE_OPTIONS.map(([v, l]) => (
            <label key={v} className="tm-radio">
              <input
                type="radio"
                name={ids.tires}
                value={v}
                checked={tires === v}
                onChange={() => {
                  setTires(v);
                  setMessage('');
                }}
              />
              {l}
            </label>
          ))}
        </div>
        <p className="subtle">
          Tires matter most for grip, so they shape the cold, wet and snow warnings on spirited drives. Stock tires count as performance tires
          on sports cars and all-season on everything else.
        </p>
      </fieldset>

      <div className="tm-actions stack gap-sm">
      <div className="row wrap gap-sm">
        <button type="submit" className="btn primary">
          Save
        </button>
        <button type="button" className="btn" onClick={clear}>
          Clear my answers
        </button>
      </div>
      <p role="status" aria-live="polite" className="tm-saved">
        {message}
      </p>
      <p className="subtle">
        Your answers raise how closely the advice fits your car and turn “If your car has…” tips into direct instructions. They stay on this device unless you sign in; then they sync with your account.
      </p>
      </div>

      {confirmField && (() => {
        const isWeight = confirmField === 'weight';
        const src = isWeight ? estimate.weightSource : estimate.powerSource;
        if (!isDatabaseSource(src)) return null;
        const db = databaseName(src);
        const value = isWeight ? `${fmt(estimate.curbWeightLb)} lb` : `${fmt(estimate.horsepower)} hp`;
        // Out of its card, like `Dialog`.
        return createPortal(
          <div
            className="tm-dialog-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) cancelUnlock();
            }}
          >
            <div className="tm-dialog" role="dialog" aria-modal="true" aria-labelledby={ids.dialogTitle} aria-describedby={ids.dialogBody}>
              <h3 id={ids.dialogTitle} className="tm-dialog-title">
                {isWeight ? 'Override database curb weight?' : 'Override database horsepower?'}
              </h3>
              <p id={ids.dialogBody} className="tm-dialog-body">
                {isWeight
                  ? `This curb weight (${value}) was pulled directly from the ${db} for your vehicle, so it’s usually already accurate. You only need to change it if your car has been modified or you have a verified scale weight.`
                  : `This horsepower rating (${value}) was pulled directly from the ${db} for your vehicle, so it’s usually already accurate. You only need to change it if your car has been modified or the record doesn’t match your trim.`}
              </p>
              <div className="tm-dialog-actions">
                <button type="button" className="btn" onClick={confirmUnlock}>
                  Edit anyway
                </button>
                <button ref={keepBtnRef} type="button" className="btn primary" onClick={cancelUnlock}>
                  Keep database value
                </button>
              </div>
            </div>
          </div>,
          document.body,
        );
      })()}
    </form>
  );
}

function SourcePill({ source, hasOverride }: { source: SpecSource; hasOverride: boolean }) {
  const { text, tone } = sourceBadge(source, hasOverride);
  return <span className={`badge ${tone} tm-source`.trim()}>{text}</span>;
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

const TRI_OPTIONS = [
  ['yes', 'Yes'],
  ['no', 'No'],
  ['', 'Not sure'],
] as const;

function TriField({ label, hint, value, onChange }: { label: string; hint?: string; value: Tri; onChange: (v: Tri) => void }) {
  const id = useId();
  const hintId = useId();
  return (
    <div className="tm-tri">
      <div className="tm-tri-text">
        <strong id={id}>{label}</strong>
        {hint && (
          <span id={hintId} className="muted">
            {hint}
          </span>
        )}
      </div>
      <RadioSeg<Tri> labelledBy={id} describedBy={hint ? hintId : undefined} options={TRI_OPTIONS} value={value} onChange={onChange} />
    </div>
  );
}
