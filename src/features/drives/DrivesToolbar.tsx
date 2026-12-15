/**
 * The Spirited drives sticky bar (WORKSTREAM D): once there are results, the searched area on one line with Edit area;
 * always, the preset chips (scrolling sideways on phones) and the Preferences button with a count of changed settings.
 */
import { forwardRef, type RefObject } from 'react';
import { useSafetyStore } from './conditions/safetyStore';
import { useDrivesUi } from './drivesUiStore';
import { PresetChips, TuneIcon } from './PreferencesPanel';
import { usePreferencesStore } from './preferencesStore';
import { changedSettingsCount } from './prefsDiff';

export interface AreaSummary {
  place: string;
  detail: string;
}

export interface DrivesToolbarProps {
  /** Shown once drives have been searched. */
  area?: AreaSummary;
  /** Whether the area form is showing; undefined hides the Edit area button (the form can't be hidden right now). */
  areaOpen?: boolean;
  areaFormId: string;
  onToggleArea: () => void;
  prefsButtonRef: RefObject<HTMLButtonElement | null>;
}

export const DrivesToolbar = forwardRef<HTMLDivElement, DrivesToolbarProps>(function DrivesToolbar(p, ref) {
  const prefsOpen = useDrivesUi((s) => s.prefsOpen);
  const { togglePrefs, openPrefs } = useDrivesUi.getState();
  const prefs = usePreferencesStore((s) => s.prefs);
  const basePresetId = usePreferencesStore((s) => s.basePresetId);
  const importance = useSafetyStore((s) => s.importance);
  const changedCount = changedSettingsCount(prefs, basePresetId, importance);
  return (
    <div ref={ref} className="sd-bar" role="region" aria-label="Search area and preferences">
      {p.area && (
        <div className="sd-bar-area">
          <svg className="sd-bar-pin" viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
            <path d="M8 14.5s4.5-4.3 4.5-8a4.5 4.5 0 10-9 0c0 3.7 4.5 8 4.5 8z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            <circle cx="8" cy="6.5" r="1.6" fill="currentColor" />
          </svg>
          <p className="sd-bar-place">
            <strong>{p.area.place}</strong>
            <span className="subtle"> · {p.area.detail}</span>
          </p>
          {p.areaOpen !== undefined && (
            <button type="button" className="btn sm ghost sd-bar-edit" aria-expanded={p.areaOpen} aria-controls={p.areaFormId} onClick={p.onToggleArea}>
              {p.areaOpen ? 'Hide area' : 'Edit area'}
            </button>
          )}
        </div>
      )}
      <div className="sd-bar-prefs">
        <div className="sd-bar-chips">
          <PresetChips variant="bar" onCustomEmpty={() => openPrefs('roads')} />
        </div>
        <button
          ref={p.prefsButtonRef}
          type="button"
          className="btn sm sd-prefs-btn"
          aria-haspopup="dialog"
          aria-expanded={prefsOpen}
          aria-label={changedCount > 0 ? `Preferences, ${changedCount} changed from the preset` : 'Preferences'}
          onClick={togglePrefs}
        >
          <TuneIcon />
          <span className="sd-prefs-label">Preferences</span>
          {changedCount > 0 && (
            <span className="sd-prefs-count" aria-hidden>
              {changedCount}
            </span>
          )}
        </button>
      </div>
    </div>
  );
});
