/** Which mix (preset, the saved one of your own, or unsaved changes) the road preferences are on. */
import { DRIVE_PRESETS } from '../../engine/drives/preferences';
import { isDefaultImportance } from '../../engine/drives/safety/weights';
import { useSafetyStore } from './conditions/safetyStore';
import { isOnCustom, usePreferencesStore } from './preferencesStore';

export function usePresetState() {
  const presetId = usePreferencesStore((s) => s.presetId);
  const importance = useSafetyStore((s) => s.importance);
  const hasCustom = usePreferencesStore((s) => s.custom !== null);
  // Derived in the selector, so a slider step that doesn't change it doesn't re-render the reader.
  const onCustom = usePreferencesStore((s) => isOnCustom(s.custom, s.prefs, importance));
  // A preset untouched (its values and Normal risk importance) needs no saving; anything else that isn't the saved
  // setup is unsaved.
  const unsaved = !onCustom && !(presetId !== 'custom' && isDefaultImportance(importance));
  return { hasCustom, onCustom, unsaved, value: onCustom ? ('custom' as const) : unsaved ? ('changed' as const) : presetId };
}

/** The mixes to choose from: the presets, the saved one, and the changed one while it is on. */
export function useMixes() {
  const { hasCustom, value } = usePresetState();
  const { setPreset, applyCustom } = usePreferencesStore.getState();
  const options = [
    ...(value === 'changed' ? [{ value: 'changed' as const, label: 'Changed mix', note: 'A mix you changed but have not saved.' }] : []),
    ...DRIVE_PRESETS.map((p) => ({ value: p.id, label: p.label, note: p.description })),
    ...(hasCustom ? [{ value: 'custom' as const, label: 'Your own mix', note: 'The one you saved in Road preferences.' }] : []),
  ];
  const pick = (id: typeof value) => {
    if (id === 'custom') applyCustom();
    else if (id !== 'changed') setPreset(id);
  };
  return { value, options, pick };
}
