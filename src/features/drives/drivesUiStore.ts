/**
 * Go for a drive: which part of the left panel is showing. Shared by the panel and the top bar's Area and Mix
 * (DrivesSummary, DrivesPanel), and kept out of SpiritedDrives so opening the preferences doesn't re-render the map.
 */
import { create } from 'zustand';
import { askMap } from '../map/mapDrawn';

export type DrivesTab = 'nearby' | 'mine';

interface DrivesUiState {
  tab: DrivesTab;
  /** The road preferences are showing in place of the list. */
  prefsOpen: boolean;
  /** On a phone: the area form was opened again after a search (it is always open before the first one). */
  areaOpen: boolean;
  /** On a phone: the picked drive is open in place of the list (kept here for a reload only). */
  pageOpen: boolean;
  /** Asks the top bar to open its Area. */
  askArea: boolean;
  /** Goes up each time the list is asked for from the top bar: the panel shows it, even if it was folded away. */
  shows: number;
  setTab: (tab: DrivesTab) => void;
  openPrefs: () => void;
  closePrefs: () => void;
  /** Shows the area form, wherever the panel was. */
  openArea: () => void;
  closeArea: () => void;
  showList: () => void;
  /** Leaving the page starts it fresh next time. */
  reset: () => void;
}

const FRESH = { tab: 'nearby' as DrivesTab, prefsOpen: false, areaOpen: false, pageOpen: false, askArea: false, shows: 0 };

export const useDrivesUi = create<DrivesUiState>()((set) => ({
  ...FRESH,
  setTab: (tab) => {
    askMap(); // the other tab has other drives on the map
    set({ tab, prefsOpen: false });
  },
  openPrefs: () => set({ prefsOpen: true, tab: 'nearby' }),
  closePrefs: () => set({ prefsOpen: false }),
  openArea: () => set({ areaOpen: true, prefsOpen: false, tab: 'nearby' }),
  closeArea: () => set({ areaOpen: false }),
  showList: () => set((s) => ({ tab: 'nearby', prefsOpen: false, areaOpen: false, shows: s.shows + 1 })),
  reset: () => set(FRESH),
}));
