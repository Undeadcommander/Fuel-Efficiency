/** Preferences for the Spirited drives finder: preset chips plus a collapsed "Fine-tune" panel (WORKSTREAM D). */
import { useId } from 'react';
import {
  DRIVE_MINUTES_LIMITS,
  DRIVE_PRESETS,
  STOPS_LIMITS,
  STOPS_NO_LIMIT,
  type DrivePreferences,
  type HighwayPref,
  type HillsPref,
  type RoadCharacterPref,
} from '../../engine/drives/preferences';
import { usePreferencesStore } from './preferencesStore';

export function formatMinutes(min: number, edge: 'min' | 'max'): string {
  if (edge === 'min' && min <= DRIVE_MINUTES_LIMITS.min) return 'No minimum';
  if (edge === 'max' && min >= DRIVE_MINUTES_LIMITS.max) return 'No maximum';
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export const formatStops = (n: number): string => (n >= STOPS_NO_LIMIT ? 'Any' : `${n}`);

interface SegProps<T extends string> {
  legend: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
}

function Seg<T extends string>({ legend, value, options, onChange }: SegProps<T>) {
  const uid = useId();
  return (
    <fieldset className="sd-fieldset stack gap-xs">
      <legend className="eyebrow">{legend}</legend>
      <div className="sd-seg">
        {options.map((o) => (
          <label key={o.value} className={`sd-seg-opt ${value === o.value ? 'is-on' : ''}`}>
            <input type="radio" name={`${uid}-seg`} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const CHARACTER_OPTIONS: readonly { value: RoadCharacterPref; label: string }[] = [
  { value: 'flowing', label: 'Flowing sweepers' },
  { value: 'mixed', label: 'Mixed' },
  { value: 'technical', label: 'Tight & technical' },
];
const HILLS_OPTIONS: readonly { value: HillsPref; label: string }[] = [
  { value: 'flat', label: 'Flat' },
  { value: 'some', label: 'Some' },
  { value: 'mountain', label: 'Mountain' },
];
const HIGHWAY_OPTIONS: readonly { value: HighwayPref; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'little', label: 'A little' },
  { value: 'ok', label: 'OK' },
];

export function PreferencesPanel() {
  const uid = useId();
  const presetId = usePreferencesStore((s) => s.presetId);
  const prefs = usePreferencesStore((s) => s.prefs);
  const { setPreset, update, resetToPreset } = usePreferencesStore.getState();
  const set = (p: Partial<DrivePreferences>) => update(p);
  const { min, max, step } = DRIVE_MINUTES_LIMITS;

  return (
    <section className="sd-prefs stack gap-sm" aria-label="Drive preferences">
      <div className="row gap-sm sd-prefs-head">
        <span className="eyebrow">Preferences</span>
        {presetId === 'custom' && <span className="badge info">Customized</span>}
      </div>

      <div className="sd-presets" role="group" aria-label="Preset">
        {DRIVE_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`chip sd-preset ${presetId === p.id ? 'is-on' : ''}`}
            aria-pressed={presetId === p.id}
            aria-describedby={`${uid}-${p.id}`}
            onClick={() => setPreset(p.id)}
          >
            {p.label}
          </button>
        ))}
        {DRIVE_PRESETS.map((p) => (
          <span key={p.id} id={`${uid}-${p.id}`} className="sr-only">
            {p.description}
          </span>
        ))}
      </div>

      <details className="sd-finetune">
        <summary>Fine-tune</summary>
        <div className="stack sd-finetune-body">
          <fieldset className="sd-fieldset stack gap-xs">
            <legend className="eyebrow">Drive time</legend>
            <label className="sd-range" htmlFor={`${uid}-min`}>
              <span>At least</span>
              <output htmlFor={`${uid}-min`}>{formatMinutes(prefs.minMinutes, 'min')}</output>
            </label>
            <input
              id={`${uid}-min`}
              type="range"
              min={min}
              max={max}
              step={step}
              value={prefs.minMinutes}
              onChange={(e) => {
                const v = Number(e.target.value);
                set({ minMinutes: v, ...(v > prefs.maxMinutes ? { maxMinutes: v } : {}) });
              }}
            />
            <label className="sd-range" htmlFor={`${uid}-max`}>
              <span>At most</span>
              <output htmlFor={`${uid}-max`}>{formatMinutes(prefs.maxMinutes, 'max')}</output>
            </label>
            <input
              id={`${uid}-max`}
              type="range"
              min={min}
              max={max}
              step={step}
              value={prefs.maxMinutes}
              onChange={(e) => {
                const v = Number(e.target.value);
                set({ maxMinutes: v, ...(v < prefs.minMinutes ? { minMinutes: v } : {}) });
              }}
            />
          </fieldset>

          <Seg legend="Road character" value={prefs.roadCharacter} options={CHARACTER_OPTIONS} onChange={(roadCharacter) => set({ roadCharacter })} />
          <Seg legend="Hills" value={prefs.hills} options={HILLS_OPTIONS} onChange={(hills) => set({ hills })} />

          <div className="stack gap-xs">
            <label className="sd-range" htmlFor={`${uid}-stops`}>
              <span className="eyebrow">Stops per 10 mi</span>
              <output htmlFor={`${uid}-stops`}>{formatStops(prefs.maxStopsPer10Mi)}</output>
            </label>
            <input
              id={`${uid}-stops`}
              type="range"
              min={STOPS_LIMITS.min}
              max={STOPS_LIMITS.max}
              step={STOPS_LIMITS.step}
              value={prefs.maxStopsPer10Mi}
              onChange={(e) => set({ maxStopsPer10Mi: Number(e.target.value) })}
            />
          </div>

          <Seg legend="Highways" value={prefs.highways} options={HIGHWAY_OPTIONS} onChange={(highways) => set({ highways })} />

          <label className="row gap-sm toggle">
            <input type="checkbox" checked={prefs.allowOutAndBack} onChange={(e) => set({ allowOutAndBack: e.target.checked })} />
            <span>Allow out-and-back drives</span>
          </label>

          <div className="stack gap-xs">
            <label className="row gap-sm toggle">
              <input
                type="checkbox"
                checked={prefs.allowPopulated}
                aria-describedby={`${uid}-pop`}
                onChange={(e) => set({ allowPopulated: e.target.checked })}
              />
              <span>Allow moderately populated areas</span>
            </label>
            <p id={`${uid}-pop`} className="subtle sd-helper">
              Off: aims for quieter roads away from towns and suburbs. <span className="badge">Applies on next search</span>
            </p>
          </div>

          <div>
            <button type="button" className="btn sm" onClick={resetToPreset}>
              Reset to preset
            </button>
          </div>
        </div>
      </details>
    </section>
  );
}
