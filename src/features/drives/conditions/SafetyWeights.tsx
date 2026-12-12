/**
 * Safety weights: how much each risk category counts toward a drive's risk score. A live % bar shows the split;
 * a five-step "how much I care" control per category adjusts it. The base split comes from the drive preset.
 */
import { useId, useMemo } from 'react';
import { DRIVE_PRESETS } from '../../../engine/drives/preferences';
import { tireAssumption } from '../../../engine/drives/safety/tires';
import {
  allIgnored,
  CATEGORY_HINT,
  CATEGORY_LABEL,
  effectiveWeights,
  IMPORTANCE_LABELS,
  isDefaultImportance,
  PRESET_SAFETY_WEIGHTS,
  PRESET_WEIGHT_REASON,
  SAFETY_CATEGORIES,
  type Importance,
  type SafetyWeights as Weights,
} from '../../../engine/drives/safety/weights';
import { useAppStore } from '../../../state/store';
import { Seg, Tip, type SegOption } from '../PreferencesPanel';
import { usePreferencesStore } from '../preferencesStore';
import { useSafetyStore } from './safetyStore';

const IMPORTANCE_TIPS = [
  "Doesn't count toward the score. Severe hazards (ice, storms, closures) still mark a drive High risk.",
  'Counts half as much as the preset suggests.',
  "The preset's weight.",
  'Counts more than the preset suggests.',
  'Counts the most.',
] as const;

const options: readonly SegOption<string>[] = IMPORTANCE_LABELS.map((label, i) => ({ value: String(i), label, tip: IMPORTANCE_TIPS[i] }));

/** The current effective weights (preset base x the driver's steps). Stable between renders: risk timelines memoize on it. */
export function useSafetyWeights(): Weights {
  const basePresetId = usePreferencesStore((s) => s.basePresetId);
  const importance = useSafetyStore((s) => s.importance);
  return useMemo(() => effectiveWeights(PRESET_SAFETY_WEIGHTS[basePresetId], importance), [basePresetId, importance]);
}

/** The stacked bar: one labeled segment per category, widths = weights. */
export function WeightBar({ weights, className = '' }: { weights: Weights; className?: string }) {
  const summary = SAFETY_CATEGORIES.map((c) => `${CATEGORY_LABEL[c]} ${weights[c]}%`).join(', ');
  return (
    <div className={`sd-wbar ${className}`} role="img" aria-label={`Safety weights: ${summary}`}>
      {SAFETY_CATEGORIES.filter((c) => weights[c] > 0).map((c) => (
        <span key={c} className={`sd-wbar-seg sd-cat--${c}`} style={{ flexGrow: weights[c] }} title={`${CATEGORY_LABEL[c]} ${weights[c]}%`}>
          {/* Percent only: names don't fit narrow segments; the colored legend under the bar names them. */}
          {weights[c] >= 6 ? `${weights[c]}%` : ''}
        </span>
      ))}
    </div>
  );
}

export function SafetyWeights() {
  const uid = useId();
  const vehicle = useAppStore((s) => s.vehicle);
  const setStep = useAppStore((s) => s.setStep);
  const basePresetId = usePreferencesStore((s) => s.basePresetId);
  const importance = useSafetyStore((s) => s.importance);
  const hideHighRisk = useSafetyStore((s) => s.hideHighRisk);
  const { setImportance, resetImportance, setHideHighRisk } = useSafetyStore.getState();
  const weights = useSafetyWeights();
  const presetLabel = DRIVE_PRESETS.find((p) => p.id === basePresetId)?.label ?? 'Balanced';
  const custom = !isDefaultImportance(importance);
  const tires = vehicle ? tireAssumption(vehicle) : undefined;

  return (
    <section className="sd-safety stack gap-sm" aria-labelledby={`${uid}-title`}>
      <div className="row gap-sm wrap sd-prefs-head">
        <span id={`${uid}-title`} className="eyebrow">
          Safety weights
        </span>
        <span className={`badge ${custom ? 'info' : 'ok'}`}>{custom ? 'Adjusted' : `From ${presetLabel} preset`}</span>
        {custom && (
          <button type="button" className="btn sm ghost" onClick={resetImportance}>
            Reset to {presetLabel}
          </button>
        )}
      </div>
      <p className="subtle sd-helper">
        How much each kind of risk counts in every drive's risk score. {PRESET_WEIGHT_REASON[basePresetId]}
      </p>

      <WeightBar weights={weights} />
      <ul className="sd-wlegend" aria-hidden="true">
        {SAFETY_CATEGORIES.map((c) => (
          <li key={c}>
            <span className={`sd-wswatch sd-cat--${c}`} />
            {CATEGORY_LABEL[c]} <strong>{weights[c]}%</strong>
          </li>
        ))}
      </ul>

      <div className="stack gap-sm">
        {SAFETY_CATEGORIES.map((c) => (
          <div key={c} className="sd-wrow">
            <Seg
              legend={`${CATEGORY_LABEL[c]} · ${weights[c]}%`}
              value={String(importance[c])}
              options={options}
              onChange={(v) => setImportance(c, Number(v) as Importance)}
            />
            <p className="subtle sd-helper">{CATEGORY_HINT[c]}</p>
          </div>
        ))}
      </div>

      {allIgnored(importance) && (
        <p className="alert warn" role="note">
          Every category is set to Ignore: scores only flag severe hazards (ice, storms, closures).
        </p>
      )}

      <Tip text="Hides drives that are High risk if you leave now. Severe hazards always count as High.">
        {(tipId) => (
          <label className="row gap-sm toggle">
            <input type="checkbox" checked={hideHighRisk} aria-describedby={tipId} onChange={(e) => setHideHighRisk(e.target.checked)} />
            <span>Hide high-risk drives</span>
          </label>
        )}
      </Tip>

      {tires && (
        <div className="alert info sd-tires" role="note">
          <p>
            <strong>Tires matter more than anything else for grip.</strong> Scores assume: {tires.label}.
            {tires.source === 'class-typical'
              ? ' If your car has different tires, set them so cold, wet and snow are judged right.'
              : ''}
          </p>
          <div>
            <button type="button" className="btn sm" onClick={() => setStep('vehicle')}>
              {tires.source === 'class-typical' ? 'Set your tires' : 'Change tires'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
