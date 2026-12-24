/**
 * "Roads you like": the road preferences, in the left panel in place of the list. Changes apply live, so the map beside
 * it (above it on phones) already shows the drives they leave. Each part subscribes only to the settings it shows, so
 * dragging one slider re-renders that slider alone.
 */
import { memo, useEffect, useId, useRef, type ReactNode } from 'react';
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
import { MOSTLY_DRIVEN_THRESHOLD_PCT } from '../../engine/drives/drivenOverlap';
import { tireAssumption } from '../../engine/drives/safety/tires';
import {
  allIgnored,
  CATEGORY_HINT,
  CATEGORY_LABEL,
  IMPORTANCE_LABELS,
  isDefaultImportance,
  PRESET_WEIGHT_REASON,
  SAFETY_CATEGORIES,
  type Importance,
  type SafetyCategory,
} from '../../engine/drives/safety/weights';
import { rangeFill } from '../../shared/rangeFill';
import { ChevronLeft } from '../../shell/icons';
import { RadioSeg } from '../../shell/RadioSeg';
import { SwitchRow } from '../../shell/SwitchRow';
import { useAppStore } from '../../state/store';
import { useSafetyStore } from './conditions/safetyStore';
import { useSafetyWeights } from './conditions/useSafetyWeights';
import { WeightBar } from './conditions/WeightBar';
import { usePreferencesStore } from './preferencesStore';
import { usePresetState } from './presetState';
import { useMyDrives } from './saved/myDrivesStore';
import { goTo } from '../../shell/goTo';

export function formatMinutes(min: number, edge: 'min' | 'max'): string {
  if (edge === 'min' && min <= DRIVE_MINUTES_LIMITS.min) return 'Any';
  if (edge === 'max' && min >= DRIVE_MINUTES_LIMITS.max) return 'Any';
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export const formatStops = (n: number): string => (n >= STOPS_NO_LIMIT ? 'Any' : n === 0 ? 'None' : `Up to ${n}`);

/** "Show 6 drives" / "Show 1 drive" / "Done" (before a search). */
export function showDrivesLabel(n: number | undefined): string {
  if (n === undefined) return 'Done';
  return `Show ${n} ${n === 1 ? 'drive' : 'drives'}`;
}

const CORNERS: ReadonlyArray<readonly [RoadCharacterPref, string]> = [
  ['flowing', 'Sweeping'],
  ['mixed', 'A mix'],
  ['technical', 'Tight'],
];
const HILLS: ReadonlyArray<readonly [HillsPref, string]> = [
  ['flat', 'Flat'],
  ['some', 'Some'],
  ['mountain', 'Mountains'],
];
const HIGHWAYS: ReadonlyArray<readonly [HighwayPref, string]> = [
  ['none', 'None'],
  ['little', 'A little'],
  ['ok', 'Any'],
];
const IMPORTANCE = IMPORTANCE_LABELS.map((label, i) => [String(i), label] as const);

const update = (p: Partial<DrivePreferences>) => usePreferencesStore.getState().update(p);

function Section({ title, id, children }: { title: string; id: string; children: ReactNode }) {
  return (
    <section className="pf-section" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  );
}

function Slider({
  label,
  text,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  /** The value in words: shown beside the label, and read out by screen readers from the slider itself. */
  text: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  const id = useId();
  return (
    <div className="pf-slider">
      <label htmlFor={id}>{label}</label>
      <span className="pf-value" aria-hidden="true">
        {text}
      </span>
      <input
        id={id}
        type="range"
        className="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-valuetext={text}
        style={rangeFill(value, min, max)}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  );
}

function DriveTime() {
  const minMinutes = usePreferencesStore((s) => s.prefs.minMinutes);
  const maxMinutes = usePreferencesStore((s) => s.prefs.maxMinutes);
  return (
    <>
      <Slider
        label="At least"
        text={formatMinutes(minMinutes, 'min')}
        value={minMinutes}
        {...DRIVE_MINUTES_LIMITS}
        onChange={(v) => update({ minMinutes: v, ...(v > maxMinutes ? { maxMinutes: v } : {}) })}
      />
      <Slider
        label="At most"
        text={formatMinutes(maxMinutes, 'max')}
        value={maxMinutes}
        {...DRIVE_MINUTES_LIMITS}
        onChange={(v) => update({ maxMinutes: v, ...(v < minMinutes ? { minMinutes: v } : {}) })}
      />
    </>
  );
}

function Corners({ id }: { id: string }) {
  const value = usePreferencesStore((s) => s.prefs.roadCharacter);
  return <RadioSeg labelledBy={id} options={CORNERS} value={value} onChange={(roadCharacter) => update({ roadCharacter })} />;
}
function Hills({ id }: { id: string }) {
  const value = usePreferencesStore((s) => s.prefs.hills);
  return <RadioSeg labelledBy={id} options={HILLS} value={value} onChange={(hills) => update({ hills })} />;
}
function Highways({ id }: { id: string }) {
  const value = usePreferencesStore((s) => s.prefs.highways);
  return <RadioSeg labelledBy={id} options={HIGHWAYS} value={value} onChange={(highways) => update({ highways })} />;
}

function Stops() {
  const stops = usePreferencesStore((s) => s.prefs.maxStopsPer10Mi);
  return <Slider label="Stops every 10 mi" text={formatStops(stops)} value={stops} {...STOPS_LIMITS} onChange={(maxStopsPer10Mi) => update({ maxStopsPer10Mi })} />;
}

function RoadSwitches() {
  const outAndBack = usePreferencesStore((s) => s.prefs.allowOutAndBack);
  const populated = usePreferencesStore((s) => s.prefs.allowPopulated);
  const hideDriven = useMyDrives((s) => s.hideMostlyDriven);
  return (
    <>
      <SwitchRow title="Out-and-back drives" detail="Turn around and return the same way" checked={outAndBack} onChange={(allowOutAndBack) => update({ allowOutAndBack })} />
      <SwitchRow title="Roads through towns" detail="Off keeps to quieter roads" checked={populated} onChange={(allowPopulated) => update({ allowPopulated })} />
      <SwitchRow
        title="Only new roads"
        detail={`Hides drives where you’ve driven ${MOSTLY_DRIVEN_THRESHOLD_PCT}% or more`}
        checked={hideDriven}
        onChange={useMyDrives.getState().setHideMostlyDriven}
      />
    </>
  );
}

function RiskLevel({ category, share }: { category: SafetyCategory; share: number }) {
  const value = useSafetyStore((s) => s.importance[category]);
  const id = useId();
  return (
    <div className="pf-risk">
      <div className="pf-risk-head">
        <span id={id}>{CATEGORY_LABEL[category]}</span>
        <strong>{share}%</strong>
      </div>
      <RadioSeg
        equal
        labelledBy={id}
        describedBy={`${id}-hint`}
        options={IMPORTANCE}
        value={String(value)}
        onChange={(v) => useSafetyStore.getState().setImportance(category, Number(v) as Importance)}
      />
      <p id={`${id}-hint`} className="muted">
        {CATEGORY_HINT[category]}
      </p>
    </div>
  );
}

function Risks() {
  const ignored = useSafetyStore((s) => allIgnored(s.importance));
  const hideHighRisk = useSafetyStore((s) => s.hideHighRisk);
  const vehicle = useAppStore((s) => s.vehicle);
  const tires = vehicle ? tireAssumption(vehicle) : undefined;
  const weights = useSafetyWeights();
  const mixId = usePreferencesStore((s) => s.basePresetId);
  const adjusted = useSafetyStore((s) => !isDefaultImportance(s.importance));
  const mix = DRIVE_PRESETS.find((p) => p.id === mixId)?.label ?? 'Balanced';
  return (
    <>
      <div className="pf-split">
        <span className={`badge ${adjusted ? 'info' : 'ok'}`}>{adjusted ? 'Adjusted' : `From the ${mix} mix`}</span>
        {adjusted && (
          <button type="button" className="text-link" onClick={useSafetyStore.getState().resetImportance}>
            Back to the {mix} split
          </button>
        )}
      </div>
      <p className="muted">How much each kind of risk counts in a drive’s risk score. {PRESET_WEIGHT_REASON[mixId]}</p>
      <WeightBar weights={weights} />
      {SAFETY_CATEGORIES.map((c) => (
        <RiskLevel key={c} category={c} share={weights[c]} />
      ))}
      <p className="muted" role={ignored ? 'note' : undefined}>
        {ignored ? 'With all four ignored, only ice, storms and closures are flagged.' : 'Ice, storms and closures always warn you.'}
      </p>
      <SwitchRow title="Hide risky drives" detail="The ones marked “Not now” or high risk" checked={hideHighRisk} onChange={useSafetyStore.getState().setHideHighRisk} />
      {tires && (
        <p className="muted">
          Grip depends most on your tires. This assumes {tires.label.charAt(0).toLowerCase() + tires.label.slice(1)}.{' '}
          <button type="button" className="text-link" onClick={() => goTo('vehicle')}>
            {tires.source === 'class-typical' ? 'Set your tires' : 'Change tires'}
          </button>
        </p>
      )}
    </>
  );
}

function Mixes() {
  const { hasCustom, unsaved, value } = usePresetState();
  const { setPreset, applyCustom, saveCustom } = usePreferencesStore.getState();
  const about =
    value === 'custom'
      ? 'Your own mix.'
      : value === 'changed'
        ? hasCustom
          ? 'Changed. Saving replaces your own mix.'
          : 'Changed. Save it to come back to it.'
        : DRIVE_PRESETS.find((p) => p.id === value)?.description;
  return (
    <>
      <div className="pf-chips" role="group" aria-label="Mix">
        {DRIVE_PRESETS.map((p) => (
          <button key={p.id} type="button" className="pill" aria-pressed={value === p.id} onClick={() => setPreset(p.id)}>
            {p.label}
          </button>
        ))}
        {hasCustom && (
          <button type="button" className="pill" aria-pressed={value === 'custom'} onClick={applyCustom}>
            Your own
          </button>
        )}
      </div>
      <div className="pf-about">
        <p className="muted" role="status">
          {about}
        </p>
        {unsaved && (
          <button type="button" className="btn sm" onClick={saveCustom}>
            Save this mix
          </button>
        )}
      </div>
    </>
  );
}

/** Memoized: the list behind the pane re-ranks on every step, and must not re-render the controls being dragged. */
const Settings = memo(function Settings() {
  const uid = useId();
  return (
    <>
        <Section title="Drive time" id={`${uid}-time`}>
          <DriveTime />
        </Section>
        <Section title="Corners" id={`${uid}-corners`}>
          <Corners id={`${uid}-corners`} />
        </Section>
        <Section title="Hills" id={`${uid}-hills`}>
          <Hills id={`${uid}-hills`} />
        </Section>
        <Section title="Highway" id={`${uid}-highway`}>
          <Highways id={`${uid}-highway`} />
        </Section>
        <Section title="Town and stops" id={`${uid}-town`}>
          <Stops />
          <RoadSwitches />
        </Section>
        <Section title="How much each risk matters" id={`${uid}-risk`}>
          <Risks />
        </Section>
    </>
  );
});

/** `backLabel`: the list it goes back to, e.g. "Four good drives". `shownCount`: undefined before a search. */
export function PreferencesPane({ backLabel, shownCount, onClose }: { backLabel: string; shownCount?: number; onClose: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  return (
    <div
      className="pf"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="ws-pad stack">
        <button type="button" className="ws-back" onClick={onClose}>
          <ChevronLeft size={18} /> {backLabel}
        </button>
        <h1 className="ws-title" ref={heading} tabIndex={-1}>
          Roads you like
        </h1>
        <Mixes />
      </div>
      <Settings />
      <div className="pf-foot sheet-foot">
        <button type="button" className="btn primary" onClick={onClose}>
          {showDrivesLabel(shownCount)}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            usePreferencesStore.getState().resetToPreset();
            useSafetyStore.getState().resetImportance();
          }}
        >
          Reset
        </button>
      </div>
    </div>
  );
}
