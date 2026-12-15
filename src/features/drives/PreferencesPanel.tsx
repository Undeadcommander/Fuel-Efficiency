/**
 * Preferences for the Spirited drives finder (WORKSTREAM D): preset chips (in the sticky bar and the Preferences drawer),
 * the Save as Custom row, and the road preferences shown on the drawer's Roads tab.
 */
import { useId, useState, type ReactNode } from 'react';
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
import { isDefaultImportance } from '../../engine/drives/safety/weights';
import { MOSTLY_DRIVEN_THRESHOLD_PCT } from '../../engine/drives/drivenOverlap';
import { useSafetyStore } from './conditions/safetyStore';
import { isOnCustom, usePreferencesStore } from './preferencesStore';
import { useMyDrives } from './saved/myDrivesStore';

export function formatMinutes(min: number, edge: 'min' | 'max'): string {
  if (edge === 'min' && min <= DRIVE_MINUTES_LIMITS.min) return 'No minimum';
  if (edge === 'max' && min >= DRIVE_MINUTES_LIMITS.max) return 'No maximum';
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export const formatStops = (n: number): string => (n >= STOPS_NO_LIMIT ? 'Any' : `${n}`);

/** The bubble shows on hover (mouse) and on keyboard focus: see .sd-hint in drives.css. */
function tooltipShowing(el: HTMLElement): boolean {
  try {
    return el.matches(':hover') || el.querySelector(':focus-visible') !== null;
  } catch {
    return false;
  }
}

/**
 * Tooltip shown on mouse hover and keyboard focus (Escape hides it). The text is also the control's accessible
 * description: `children` gets the id to put in the control's aria-describedby.
 */
export function Tip({ text, children }: { text: string; children: (tipId: string) => ReactNode }) {
  const id = useId();
  const [hidden, setHidden] = useState(false);
  return (
    <span
      className={`sd-hint ${hidden ? 'is-dismissed' : ''}`}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || hidden) return;
        // A tooltip on screen takes the first Escape, so it doesn't also close the Preferences drawer around it.
        if (tooltipShowing(e.currentTarget)) {
          e.preventDefault();
          e.stopPropagation();
        }
        setHidden(true);
      }}
      onMouseLeave={() => setHidden(false)}
      onBlur={() => setHidden(false)}
    >
      {children(id)}
      <span role="tooltip" id={id} className="sd-hint-text">
        <span className="sd-hint-bubble">{text}</span>
      </span>
    </span>
  );
}

export interface SegOption<T extends string> {
  value: T;
  label: string;
  tip: string;
}

interface SegProps<T extends string> {
  legend: string;
  value: T;
  options: readonly SegOption<T>[];
  onChange: (v: T) => void;
}

export function Seg<T extends string>({ legend, value, options, onChange }: SegProps<T>) {
  const uid = useId();
  return (
    <fieldset className="sd-fieldset stack gap-xs">
      <legend className="eyebrow">{legend}</legend>
      <div className="sd-seg">
        {options.map((o) => (
          <Tip key={o.value} text={o.tip}>
            {(tipId) => (
              <label className={`sd-seg-opt ${value === o.value ? 'is-on' : ''}`}>
                <input
                  type="radio"
                  name={`${uid}-seg`}
                  value={o.value}
                  checked={value === o.value}
                  aria-describedby={tipId}
                  onChange={() => onChange(o.value)}
                />
                {o.label}
              </label>
            )}
          </Tip>
        ))}
      </div>
    </fieldset>
  );
}

const CHARACTER_OPTIONS: readonly SegOption<RoadCharacterPref>[] = [
  { value: 'flowing', label: 'Flowing sweepers', tip: 'Ranks long, open bends with a smooth rhythm higher.' },
  { value: 'mixed', label: 'Mixed', tip: 'No preference: any blend of corners.' },
  { value: 'technical', label: 'Tight & technical', tip: 'Ranks hairpins and tight corners higher. They reward smooth, precise inputs.' },
];
const HILLS_OPTIONS: readonly SegOption<HillsPref>[] = [
  { value: 'flat', label: 'Flat', tip: 'Ranks level roads with little climbing higher.' },
  { value: 'some', label: 'Some', tip: 'No preference on elevation.' },
  { value: 'mountain', label: 'Mountain', tip: 'Ranks big climbs, descents and elevation change higher.' },
];
const HIGHWAY_OPTIONS: readonly SegOption<HighwayPref>[] = [
  { value: 'none', label: 'None', tip: 'Drives with any highway rank lower.' },
  { value: 'little', label: 'A little', tip: 'A short highway link is fine; more than that ranks lower.' },
  { value: 'ok', label: 'OK', tip: "Highway driving doesn't affect the ranking." },
];

/** Sliders icon shared by the Custom chip and the Preferences button. */
export function TuneIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <path d="M2 4h7M12 4h2M2 8h2M7 8h7M2 12h8M13 12h1" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      <circle cx="10.5" cy="4" r="1.5" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="5.5" cy="8" r="1.5" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="11.5" cy="12" r="1.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/** Where the preferences stand: which chip is on, and whether there is anything unsaved. */
function usePresetState() {
  const presetId = usePreferencesStore((s) => s.presetId);
  const prefs = usePreferencesStore((s) => s.prefs);
  const custom = usePreferencesStore((s) => s.custom);
  const importance = useSafetyStore((s) => s.importance);
  const hasCustom = custom !== null;
  const onCustom = isOnCustom(custom, prefs, importance);
  // A preset untouched (its values and Normal safety weights) needs no saving; anything else that isn't the saved
  // Custom setup is unsaved.
  const plainPreset = presetId !== 'custom' && isDefaultImportance(importance);
  return { presetId, hasCustom, onCustom, unsaved: !onCustom && !plainPreset };
}

const customTip = (hasCustom: boolean, unsaved: boolean): string =>
  hasCustom
    ? unsaved
      ? 'Your saved setup, including safety weights. Choosing it discards the unsaved changes.'
      : 'Your saved setup, including safety weights. It stays saved when you switch presets.'
    : 'Change settings in Preferences, then press Save as Custom to keep your own setup.';

interface PresetChipsProps {
  /**
   * 'bar': the sticky bar's sideways-scrolling row. Its descriptions are native titles (a bubble would be clipped by
   * the scrolling row). 'drawer': chips with tooltips.
   */
  variant: 'bar' | 'drawer';
  /** Custom chosen before a Custom setup exists: show the settings to make one. */
  onCustomEmpty: () => void;
}

/** The preset chips plus Custom. One tap applies a preset (its safety weights too). */
export function PresetChips({ variant, onCustomEmpty }: PresetChipsProps) {
  const uid = useId();
  const { presetId, hasCustom, onCustom, unsaved } = usePresetState();
  const { setPreset, applyCustom } = usePreferencesStore.getState();
  const chips = [
    ...DRIVE_PRESETS.map((p) => ({
      id: p.id,
      label: p.label,
      tip: p.description,
      on: presetId === p.id && !onCustom,
      custom: false,
      onClick: () => setPreset(p.id),
    })),
    {
      id: 'custom',
      label: 'Custom',
      tip: customTip(hasCustom, unsaved),
      on: onCustom,
      custom: true,
      onClick: () => (hasCustom ? applyCustom() : onCustomEmpty()),
    },
  ];
  const button = (c: (typeof chips)[number], tipId: string) => (
    <button
      type="button"
      className={`chip sd-preset ${c.custom ? 'sd-preset--custom' : ''} ${c.on ? 'is-on' : ''}`}
      aria-pressed={c.on}
      aria-describedby={tipId}
      title={variant === 'bar' ? c.tip : undefined}
      onClick={c.onClick}
    >
      {c.custom && <TuneIcon />}
      {c.label}
    </button>
  );
  return (
    <div className={`sd-presets sd-presets--${variant}`} role="group" aria-label="Preset">
      {chips.map((c) =>
        variant === 'bar' ? (
          <span key={c.id} className="sd-preset-slot">
            {button(c, `${uid}-${c.id}`)}
            <span id={`${uid}-${c.id}`} className="sr-only">
              {c.tip}
            </span>
          </span>
        ) : (
          <Tip key={c.id} text={c.tip}>
            {(tipId) => button(c, tipId)}
          </Tip>
        ),
      )}
    </div>
  );
}

/** "Unsaved changes · Save as Custom", shown only when the setup differs from both its preset and the saved Custom. */
export function SaveCustomRow() {
  const { hasCustom, unsaved } = usePresetState();
  if (!unsaved) return null;
  return (
    <div className="row gap-sm wrap sd-custom-save">
      <span className="badge info">Unsaved changes</span>
      <Tip
        text={
          hasCustom
            ? 'Replaces your saved Custom setup with these preferences and safety weights.'
            : 'Keeps these preferences and safety weights as your Custom setup, so you can come back to them.'
        }
      >
        {(tipId) => (
          <button type="button" className="btn sm primary" aria-describedby={tipId} onClick={usePreferencesStore.getState().saveCustom}>
            Save as Custom
          </button>
        )}
      </Tip>
    </div>
  );
}

/** The road preferences (the Roads tab): drive time, road character, hills, stops, highways and the two toggles. */
export function RoadPreferences() {
  const uid = useId();
  const prefs = usePreferencesStore((s) => s.prefs);
  const basePresetId = usePreferencesStore((s) => s.basePresetId);
  const basePresetLabel = DRIVE_PRESETS.find((p) => p.id === basePresetId)?.label ?? 'Balanced';
  const { update, resetToPreset } = usePreferencesStore.getState();
  const hideMostlyDriven = useMyDrives((s) => s.hideMostlyDriven);
  const setHideMostlyDriven = useMyDrives((s) => s.setHideMostlyDriven);
  const set = (p: Partial<DrivePreferences>) => update(p);
  const { min, max, step } = DRIVE_MINUTES_LIMITS;

  return (
    <div className="stack sd-roads">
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

      <Tip text="Out-and-back drives turn around at the far end and come back the same way. Turn this off to see loops only.">
        {(tipId) => (
          <label className="row gap-sm toggle">
            <input
              type="checkbox"
              checked={prefs.allowOutAndBack}
              aria-describedby={tipId}
              onChange={(e) => set({ allowOutAndBack: e.target.checked })}
            />
            <span>Allow out-and-back drives</span>
          </label>
        )}
      </Tip>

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
          Off: aims for quieter roads away from towns and suburbs.
        </p>
      </div>

      <Tip text={`Hides drives where ${MOSTLY_DRIVEN_THRESHOLD_PCT}% or more of the route uses roads you've already driven.`}>
        {(tipId) => (
          <label className="row gap-sm toggle">
            <input
              type="checkbox"
              checked={hideMostlyDriven}
              aria-describedby={tipId}
              onChange={(e) => setHideMostlyDriven(e.target.checked)}
            />
            <span>Hide mostly-driven drives</span>
          </label>
        )}
      </Tip>

      <div>
        <Tip text={`Puts every setting back to the ${basePresetLabel} preset. A saved Custom setup is kept.`}>
          {(tipId) => (
            <button type="button" className="btn sm" aria-describedby={tipId} onClick={resetToPreset}>
              Reset to preset
            </button>
          )}
        </Tip>
      </div>
    </div>
  );
}
