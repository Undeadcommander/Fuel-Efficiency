/**
 * Spirited drives UI chrome state (WORKSTREAM D): whether the Preferences drawer is open and which tab it shows.
 * Kept out of SpiritedDrives so opening the drawer or switching tabs re-renders only the bar and the drawer, not the
 * map and the card list.
 */
import { create } from 'zustand';

export type PrefsTab = 'roads' | 'safety';

interface DrivesUiState {
  prefsOpen: boolean;
  prefsTab: PrefsTab;
  openPrefs: (tab?: PrefsTab) => void;
  togglePrefs: () => void;
  closePrefs: () => void;
  setPrefsTab: (tab: PrefsTab) => void;
  /** Closed, on the Roads tab: leaving the page starts it fresh next time. */
  reset: () => void;
}

export const useDrivesUi = create<DrivesUiState>()((set) => ({
  prefsOpen: false,
  prefsTab: 'roads',
  openPrefs: (tab) => set((s) => ({ prefsOpen: true, prefsTab: tab ?? s.prefsTab })),
  togglePrefs: () => set((s) => ({ prefsOpen: !s.prefsOpen })),
  closePrefs: () => set({ prefsOpen: false }),
  setPrefsTab: (prefsTab) => set({ prefsTab }),
  reset: () => set({ prefsOpen: false, prefsTab: 'roads' }),
}));
