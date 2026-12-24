/**
 * Go for a drive: which part of the left panel is showing. Shared by the panel and the top bar's Area and Mix items
 * (DrivesSummary), and kept out of SpiritedDrives so opening the preferences doesn't re-render the map.
 */
import { create } from 'zustand';

export type DrivesTab = 'nearby' | 'mine';

interface DrivesUiState {
  tab: DrivesTab;
  /** The road preferences are showing in place of the list. */
  prefsOpen: boolean;
  /** The area form was opened again after a search (it is always open before the first one). */
  areaOpen: boolean;
  setTab: (tab: DrivesTab) => void;
  openPrefs: () => void;
  closePrefs: () => void;
  /** Shows the area form, wherever the panel was. */
  openArea: () => void;
  closeArea: () => void;
  /** Leaving the page starts it fresh next time. */
  reset: () => void;
}

const FRESH = { tab: 'nearby' as DrivesTab, prefsOpen: false, areaOpen: false };

export const useDrivesUi = create<DrivesUiState>()((set) => ({
  ...FRESH,
  setTab: (tab) => set({ tab, prefsOpen: false }),
  openPrefs: () => set({ prefsOpen: true, tab: 'nearby' }),
  closePrefs: () => set({ prefsOpen: false }),
  openArea: () => set({ areaOpen: true, prefsOpen: false, tab: 'nearby' }),
  closeArea: () => set({ areaOpen: false }),
  reset: () => set(FRESH),
}));
