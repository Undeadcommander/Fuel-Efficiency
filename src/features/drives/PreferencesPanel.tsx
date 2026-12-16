/**
 * Preferences for the Spirited drives finder (WORKSTREAM D): preset chips (in the sticky bar and the Preferences drawer),
 * the Save as Custom row, and the road preferences shown on the drawer's Roads tab.
 */
import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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
import { rangeFill } from '../../shared/rangeFill';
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

/** How long the pointer rests on (or keyboard focus stays on) a control before its tooltip appears. */
export const TIP_DELAY_MS = 500;
/** The bubble never comes closer than this to the viewport's edges. */
const TIP_EDGE_PX = 8;

function isKeyboardFocus(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}

/**
 * Tooltip shown after the pointer rests on the control, or keyboard focus stays on it, for TIP_DELAY_MS; it then
 * fades in. Escape hides it until the pointer leaves or focus moves. The bubble is position: fixed and kept inside
 * the viewport, so it never widens the scrolling drawer it sits in. The text is also the control's accessible
 * description: `children` gets the id to put in the control's aria-describedby.
 */
export function Tip({ text, children }: { text: string; children: (tipId: string) => ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; below: boolean } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  const show = () => {
    if (dismissed || open || timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setOpen(true);
    }, TIP_DELAY_MS);
  };
  const hide = () => {
    cancel();
    setOpen(false);
    setPos(null);
  };

  useEffect(() => cancel, []);

  // Place the bubble above the control (below when there is no room), clamped to the viewport, before it paints.
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = anchorRef.current?.getBoundingClientRect();
    const tip = tipRef.current?.getBoundingClientRect();
    if (!anchor || !tip) return;
    const below = anchor.top - tip.height < TIP_EDGE_PX;
    const top = below ? anchor.bottom : anchor.top - tip.height;
    const maxLeft = window.innerWidth - tip.width - TIP_EDGE_PX;
    const left = Math.max(TIP_EDGE_PX, Math.min(anchor.left, maxLeft));
    setPos({ top, left, below });
  }, [open]);

  // A fixed bubble would drift off its control when anything scrolls or resizes: hide it instead.
  useEffect(() => {
    if (!open) return;
    const close = () => hide();
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  return (
    <span
      ref={anchorRef}
      className={`sd-hint${open ? ' is-open' : ''}`}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') show();
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse') return;
        setDismissed(false);
        hide();
      }}
      onFocus={(e) => {
        if (isKeyboardFocus(e.target)) show();
      }}
      onBlur={() => {
        setDismissed(false);
        hide();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        // A tooltip on screen takes the first Escape, so it doesn't also close the Preferences drawer around it.
        if (open) {
          e.preventDefault();
          e.stopPropagation();
        }
        setDismissed(true);
        hide();
      }}
    >
      {children(id)}
      <span
        ref={tipRef}
        role="tooltip"
        id={id}
        className={`sd-hint-text${pos?.below ? ' is-below' : ''}`}
        hidden={!open}
        style={open ? (pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden' }) : undefined}
      >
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

function SegImpl<T extends string>({ legend, value, options, onChange }: SegProps<T>) {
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

/** A segmented radio group. Memoized: pass a stable onChange so a change elsewhere doesn't re-render its radios. */
export const Seg = memo(SegImpl) as typeof SegImpl;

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
  const importance = useSafetyStore((s) => s.importance);
  const hasCustom = usePreferencesStore((s) => s.custom !== null);
  // Derived in the selector, so a slider step that doesn't change it doesn't re-render the chips or the Save row.
  const onCustom = usePreferencesStore((s) => isOnCustom(s.custom, s.prefs, importance));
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

/**
 * "Save as Custom" and where the setup stands. Always shown, so nothing in the drawer moves while settings change: the
 * button is greyed out (aria-disabled, still focusable so its tooltip explains why) until the setup differs from both
 * its preset and the saved Custom. It comes first, so the status text's changing width never shifts it.
 */
export function SaveCustomRow() {
  const { presetId, hasCustom, onCustom, unsaved } = usePresetState();
  const presetLabel = DRIVE_PRESETS.find((p) => p.id === presetId)?.label;
  const status = unsaved
    ? { text: 'Unsaved changes', badge: 'badge info' }
    : onCustom
      ? { text: 'Saved as Custom', badge: 'badge ok' }
      : { text: presetLabel ? `Matches ${presetLabel}` : 'No changes', badge: 'badge' };
  const tip = !unsaved
    ? 'Change a setting or safety weight to save your own setup as Custom.'
    : hasCustom
      ? 'Replaces your saved Custom setup with these preferences and safety weights.'
      : 'Keeps these preferences and safety weights as your Custom setup, so you can come back to them.';
  return (
    <div className="row gap-sm wrap sd-custom-save">
      <Tip text={tip}>
        {(tipId) => (
          <button
            type="button"
            className={`btn sm ${unsaved ? 'primary' : 'is-inactive'}`}
            aria-disabled={!unsaved}
            aria-describedby={tipId}
            onClick={() => {
              if (unsaved) usePreferencesStore.getState().saveCustom();
            }}
          >
            Save as Custom
          </button>
        )}
      </Tip>
      <span className={status.badge}>{status.text}</span>
    </div>
  );
}

const updatePrefs = (p: Partial<DrivePreferences>) => usePreferencesStore.getState().update(p);
const setRoadCharacter = (roadCharacter: RoadCharacterPref) => updatePrefs({ roadCharacter });
const setHills = (hills: HillsPref) => updatePrefs({ hills });
const setHighways = (highways: HighwayPref) => updatePrefs({ highways });

/*
 * Each part of the Roads tab subscribes only to the settings it shows, so dragging one slider re-renders that slider
 * alone. (React re-applies every input's attributes when it re-renders, which adds up on a phone during a drag.)
 */

function DriveTimeFields({ uid }: { uid: string }) {
  const minMinutes = usePreferencesStore((s) => s.prefs.minMinutes);
  const maxMinutes = usePreferencesStore((s) => s.prefs.maxMinutes);
  const { min, max, step } = DRIVE_MINUTES_LIMITS;
  return (
    <fieldset className="sd-fieldset stack gap-xs">
      <legend className="eyebrow">Drive time</legend>
      <label className="sd-range" htmlFor={`${uid}-min`}>
        <span>At least</span>
        <output htmlFor={`${uid}-min`}>{formatMinutes(minMinutes, 'min')}</output>
      </label>
      <input
        id={`${uid}-min`}
        type="range"
        className="range"
        min={min}
        max={max}
        step={step}
        value={minMinutes}
        style={rangeFill(minMinutes, min, max)}
        onChange={(e) => {
          const v = Number(e.target.value);
          updatePrefs({ minMinutes: v, ...(v > maxMinutes ? { maxMinutes: v } : {}) });
        }}
      />
      <label className="sd-range" htmlFor={`${uid}-max`}>
        <span>At most</span>
        <output htmlFor={`${uid}-max`}>{formatMinutes(maxMinutes, 'max')}</output>
      </label>
      <input
        id={`${uid}-max`}
        type="range"
        className="range"
        min={min}
        max={max}
        step={step}
        value={maxMinutes}
        style={rangeFill(maxMinutes, min, max)}
        onChange={(e) => {
          const v = Number(e.target.value);
          updatePrefs({ maxMinutes: v, ...(v < minMinutes ? { minMinutes: v } : {}) });
        }}
      />
    </fieldset>
  );
}

function StopsField({ uid }: { uid: string }) {
  const stops = usePreferencesStore((s) => s.prefs.maxStopsPer10Mi);
  return (
    <div className="stack gap-xs">
      <label className="sd-range" htmlFor={`${uid}-stops`}>
        <span className="eyebrow">Stops per 10 mi</span>
        <output htmlFor={`${uid}-stops`}>{formatStops(stops)}</output>
      </label>
      <input
        id={`${uid}-stops`}
        type="range"
        className="range"
        min={STOPS_LIMITS.min}
        max={STOPS_LIMITS.max}
        step={STOPS_LIMITS.step}
        value={stops}
        style={rangeFill(stops, STOPS_LIMITS.min, STOPS_LIMITS.max)}
        onChange={(e) => updatePrefs({ maxStopsPer10Mi: Number(e.target.value) })}
      />
    </div>
  );
}

function RoadCharacterSeg() {
  const value = usePreferencesStore((s) => s.prefs.roadCharacter);
  return <Seg legend="Road character" value={value} options={CHARACTER_OPTIONS} onChange={setRoadCharacter} />;
}

function HillsSeg() {
  const value = usePreferencesStore((s) => s.prefs.hills);
  return <Seg legend="Hills" value={value} options={HILLS_OPTIONS} onChange={setHills} />;
}

function HighwaysSeg() {
  const value = usePreferencesStore((s) => s.prefs.highways);
  return <Seg legend="Highways" value={value} options={HIGHWAY_OPTIONS} onChange={setHighways} />;
}

function RoadToggles({ uid }: { uid: string }) {
  const allowOutAndBack = usePreferencesStore((s) => s.prefs.allowOutAndBack);
  const allowPopulated = usePreferencesStore((s) => s.prefs.allowPopulated);
  const hideMostlyDriven = useMyDrives((s) => s.hideMostlyDriven);
  const setHideMostlyDriven = useMyDrives((s) => s.setHideMostlyDriven);
  return (
    <>
      <Tip text="Out-and-back drives turn around at the far end and come back the same way. Turn this off to see loops only.">
        {(tipId) => (
          <label className="row gap-sm toggle">
            <input
              type="checkbox"
              checked={allowOutAndBack}
              aria-describedby={tipId}
              onChange={(e) => updatePrefs({ allowOutAndBack: e.target.checked })}
            />
            <span>Allow out-and-back drives</span>
          </label>
        )}
      </Tip>

      <div className="stack gap-xs">
        <label className="row gap-sm toggle">
          <input
            type="checkbox"
            checked={allowPopulated}
            aria-describedby={`${uid}-pop`}
            onChange={(e) => updatePrefs({ allowPopulated: e.target.checked })}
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
    </>
  );
}

function ResetToPreset() {
  const basePresetId = usePreferencesStore((s) => s.basePresetId);
  const basePresetLabel = DRIVE_PRESETS.find((p) => p.id === basePresetId)?.label ?? 'Balanced';
  return (
    <div>
      <Tip text={`Puts every setting back to the ${basePresetLabel} preset. A saved Custom setup is kept.`}>
        {(tipId) => (
          <button type="button" className="btn sm" aria-describedby={tipId} onClick={() => usePreferencesStore.getState().resetToPreset()}>
            Reset to preset
          </button>
        )}
      </Tip>
    </div>
  );
}

/** The road preferences (the Roads tab): drive time, road character, hills, stops, highways and the toggles. */
export const RoadPreferences = memo(function RoadPreferences() {
  const uid = useId();
  return (
    <div className="stack sd-roads">
      <DriveTimeFields uid={uid} />
      <RoadCharacterSeg />
      <HillsSeg />
      <StopsField uid={uid} />
      <HighwaysSeg />
      <RoadToggles uid={uid} />
      <ResetToPreset />
    </div>
  );
});
