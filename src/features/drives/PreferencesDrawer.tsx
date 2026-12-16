/**
 * The Preferences drawer (WORKSTREAM D): presets and Save as Custom on top, then a Roads tab (road preferences) and a
 * Safety tab (safety weights). Changes apply live. On desktop it is a non-modal panel over the map, so the list
 * beside it re-ranks in view; on phones it is a modal bottom sheet whose footer button shows how many drives match.
 */
import { memo, useEffect, useId, useRef, type KeyboardEvent, type RefObject } from 'react';
import { SafetyWeights } from './conditions/SafetyWeights';
import { useDrivesUi, type PrefsTab } from './drivesUiStore';
import { PresetChips, RoadPreferences, SaveCustomRow } from './PreferencesPanel';

export type { PrefsTab };
const TABS: ReadonlyArray<{ id: PrefsTab; label: string }> = [
  { id: 'roads', label: 'Roads' },
  { id: 'safety', label: 'Safety' },
];

/** Open state and tab come from useDrivesUi, so opening the drawer doesn't re-render the page around it. */
export interface PreferencesDrawerProps {
  /** Bottom sheet (modal, with the "Show N drives" footer) instead of the side drawer. */
  sheet: boolean;
  /** Drives the current settings show; undefined before a search (the footer then just says Done). */
  shownCount?: number;
  /** Where focus goes on close when the opener can't take it back (Safari doesn't focus a clicked button). */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

/** "Show 6 drives" / "Show 1 drive" / "Done". */
export function showDrivesLabel(n: number | undefined): string {
  if (n === undefined) return 'Done';
  return `Show ${n} ${n === 1 ? 'drive' : 'drives'}`;
}

/** Memoized: the page around it re-renders as results re-rank, which needn't touch the drawer unless its props change. */
export const PreferencesDrawer = memo(function PreferencesDrawer({ sheet, shownCount, returnFocusRef }: PreferencesDrawerProps) {
  const uid = useId();
  const open = useDrivesUi((s) => s.prefsOpen);
  const tab = useDrivesUi((s) => s.prefsTab);
  const { closePrefs: onClose, setPrefsTab: onTab } = useDrivesUi.getState();
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Partial<Record<PrefsTab, HTMLButtonElement | null>>>({});
  const returnTo = useRef<HTMLElement | null>(null);

  // Open and close the native dialog in step with `open`. jsdom (tests) has no show()/showModal(): the open attribute
  // stands in. A switch between drawer and sheet (a resize) reopens it in the other mode.
  useEffect(() => {
    const d = ref.current;
    if (!d || !open) return;
    const active = document.activeElement;
    returnTo.current = active instanceof HTMLElement && active !== document.body ? active : (returnFocusRef?.current ?? null);
    if (sheet && typeof d.showModal === 'function') d.showModal();
    else if (typeof d.show === 'function') d.show();
    else d.setAttribute('open', '');
    closeRef.current?.focus();
    return () => {
      if (typeof d.close === 'function') d.close();
      else d.removeAttribute('open');
      // Back to the button that opened it (if it is still on the page).
      const back = returnTo.current;
      if (back?.isConnected) back.focus();
    };
  }, [open, sheet, returnFocusRef]);

  const onKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    // The modal sheet gets Escape as a 'cancel' event; the non-modal drawer does not.
    if (e.key === 'Escape' && !sheet) {
      e.preventDefault();
      onClose();
    }
  };

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const next =
      e.key === 'ArrowRight' ? TABS[(i + 1) % TABS.length] : e.key === 'ArrowLeft' ? TABS[(i - 1 + TABS.length) % TABS.length] : undefined;
    if (!next) return;
    e.preventDefault();
    onTab(next.id);
    tabRefs.current[next.id]?.focus();
  };

  return (
    <dialog
      ref={ref}
      className={`sd-drawer ${sheet ? 'is-sheet' : 'is-side'}`}
      aria-labelledby={`${uid}-title`}
      onKeyDown={onKeyDown}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // A click on the dialog itself (not its contents) is a click on the sheet's backdrop.
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {open && (
        <div className="sd-drawer-inner">
          <div className="sd-drawer-head">
            {sheet && <span className="sd-drawer-grip" aria-hidden />}
            <h2 id={`${uid}-title`} className="sd-drawer-title">
              Preferences
            </h2>
            <button ref={closeRef} type="button" className="btn icon sm ghost" aria-label="Close preferences" onClick={onClose}>
              <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
          </div>

          <div className="sd-drawer-body stack">
            <PresetChips variant="drawer" onCustomEmpty={() => onTab('roads')} />
            <SaveCustomRow />

            <div className="sd-tabs" role="tablist" aria-label="Preference groups">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  ref={(el) => {
                    tabRefs.current[t.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`${uid}-tab-${t.id}`}
                  className={`sd-tab ${tab === t.id ? 'is-on' : ''}`}
                  aria-selected={tab === t.id}
                  aria-controls={`${uid}-panel`}
                  tabIndex={tab === t.id ? 0 : -1}
                  onClick={() => onTab(t.id)}
                  onKeyDown={onTabKey}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <div
              role="tabpanel"
              id={`${uid}-panel`}
              aria-labelledby={`${uid}-tab-${tab}`}
              className="sd-tabpanel"
            >
              {tab === 'roads' ? <RoadPreferences /> : <SafetyWeights />}
            </div>
          </div>

          {sheet && (
            <div className="sd-drawer-foot">
              <button type="button" className="btn primary sd-go" onClick={onClose}>
                {showDrivesLabel(shownCount)}
              </button>
            </div>
          )}
        </div>
      )}
    </dialog>
  );
});
