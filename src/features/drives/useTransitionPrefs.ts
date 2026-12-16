/** The drive preferences for the results (WORKSTREAM D), updated as a React transition. */
import { startTransition, useEffect, useState } from 'react';
import type { DrivePreferences } from '../../engine/drives/preferences';
import { usePreferencesStore } from './preferencesStore';

/**
 * Like usePreferencesStore((s) => s.prefs), but a change re-renders the caller in a transition: one low-priority,
 * interruptible render per change, abandoned when the next slider step arrives. (useDeferredValue on a store
 * subscription renders twice: an urgent pass with the old value, then the deferred one.) Only for what can lag a
 * frame behind the controls, such as the ranked list.
 */
export function useTransitionPrefs(): DrivePreferences {
  const [prefs, setPrefs] = useState(() => usePreferencesStore.getState().prefs);
  useEffect(() => {
    // A change between the first render and this effect would otherwise be missed.
    setPrefs(usePreferencesStore.getState().prefs);
    return usePreferencesStore.subscribe((s) => startTransition(() => setPrefs(s.prefs)));
  }, []);
  return prefs;
}
