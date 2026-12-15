/**
 * "Your drives": the signed-in driver's saved and driven drives (plan any again, rate, remove), the "Your taste"
 * switch and reset, and a suggested preference change when the ratings point clearly one way.
 */
import { useMemo, useState } from 'react';
import { MIN_TASTE_RATINGS, suggestPreference, TASTE_MAX_POINTS, type TasteModel } from '../../../engine/drives/taste';
import type { MyDrive } from '../../../shared/api';
import { formatMiles } from '../../../shared/units';
import type { SpiritedDrive } from '../../../shared/types';
import { useSessionStore } from '../../account/sessionStore';
import { usePreferencesStore } from '../preferencesStore';
import { useMyDrives } from './myDrivesStore';
import { RateDriveDialog, TAG_LABEL } from './RateDriveDialog';
import './saved.css';

export interface MyDrivesPanelProps {
  taste: TasteModel | undefined;
  onPlan: (drive: SpiritedDrive, id?: string) => void;
  planningId?: string;
}

const byRecent = (a: MyDrive, b: MyDrive) => (b.lastDrivenAt ?? b.savedAt ?? b.updatedAt) - (a.lastDrivenAt ?? a.savedAt ?? a.updatedAt);

export function MyDrivesPanel({ taste, onPlan, planningId }: MyDrivesPanelProps) {
  const signedIn = useSessionStore((s) => Boolean(s.session));
  const drives = useMyDrives((s) => s.drives);
  const status = useMyDrives((s) => s.status);
  const error = useMyDrives((s) => s.error);
  const learning = useMyDrives((s) => s.learning);
  const dismissed = useMyDrives((s) => s.dismissed);
  const resetAt = useMyDrives((s) => s.resetAt);
  const prefs = usePreferencesStore((s) => s.prefs);
  const [rating, setRating] = useState<MyDrive | undefined>();
  const list = useMemo(() => Object.values(drives).sort(byRecent), [drives]);
  const suggestion = useMemo(() => suggestPreference(taste, prefs, dismissed), [taste, prefs, dismissed]);
  const ratedCount = list.filter((d) => d.rating).length;
  const learnedFrom = list.filter((d) => d.rating && d.rating.at > resetAt).length;
  const toGo = Math.max(0, MIN_TASTE_RATINGS - learnedFrom);

  if (!signedIn) return null;
  const { setLearning, resetTaste, remove, toggleSave, dismissSuggestion, clearError } = useMyDrives.getState();

  return (
    <>
      {suggestion && (
        <div className="alert info sd-suggest" role="note">
          <span className="sd-grow">{suggestion.text}</span>
          <span className="row gap-xs">
            <button
              type="button"
              className="btn sm primary"
              onClick={() => {
                usePreferencesStore.getState().update(suggestion.change);
                dismissSuggestion(suggestion.id);
              }}
            >
              Yes, change it
            </button>
            <button type="button" className="btn sm ghost" onClick={() => dismissSuggestion(suggestion.id)}>
              No thanks
            </button>
          </span>
        </div>
      )}
      {error && (
        <div className="alert danger" role="alert">
          <span className="sd-grow">{error}</span>
          <button type="button" className="btn sm ghost" onClick={clearError} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}
      {(list.length > 0 || status === 'loading') && (
        <details className="card sd-mine">
          <summary>
            <span className="sd-mine-title">Your drives</span>
            <span className="subtle"> ({status === 'loading' && !list.length ? 'loading…' : list.length})</span>
          </summary>
          <div className="stack sd-mine-body">
            <div className="sd-taste-ctl">
              <label className="row gap-xs">
                <input type="checkbox" checked={learning} onChange={(e) => setLearning(e.target.checked)} />
                <span>Learn my taste from my ratings</span>
              </label>
              <p className="subtle">
                {!learning
                  ? 'Off: your ratings don’t change any scores.'
                  : toGo === 0
                    ? `On: ${learnedFrom} ratings nudge each drive’s fit by up to ${TASTE_MAX_POINTS} points, shown as “Your taste” on the card.`
                    : `On: rate ${toGo} more ${toGo === 1 ? 'drive' : 'drives'} to start. A drive you rated always shows your rating.`}
                {learning && ratedCount > 0 && (
                  <>
                    {' '}
                    <button type="button" className="btn sm ghost sd-link" onClick={resetTaste}>
                      Start over
                    </button>
                  </>
                )}
              </p>
            </div>
            <ul className="sd-mine-list">
              {list.map((d) => (
                <li key={d.id} className="sd-mine-item">
                  <div className="sd-mine-head">
                    <strong>{d.drive.name}</strong>
                    <span className="row gap-xs wrap">
                      {d.saved && <span className="badge ok">Saved</span>}
                      {d.drivenCount > 0 && <span className="badge info">Driven {d.drivenCount === 1 ? 'once' : `${d.drivenCount}×`}</span>}
                      {d.rating && <span className="badge fun" aria-label={`Rated ${d.rating.stars} stars`}>{'★'.repeat(d.rating.stars)}</span>}
                    </span>
                  </div>
                  <p className="subtle">
                    {formatMiles(d.drive.route.lengthM)} · {d.drive.shape === 'loop' ? 'Loop' : 'Out and back'}
                    {d.rating?.tags.length ? ` · ${d.rating.tags.map((t) => TAG_LABEL[t]).join(', ')}` : ''}
                  </p>
                  <div className="row gap-xs wrap">
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={planningId !== undefined}
                      onClick={() => onPlan(d.drive, d.id)}
                      aria-label={`Plan this drive: ${d.drive.name}`}
                    >
                      {planningId === d.drive.id ? 'Planning…' : 'Plan it'}
                    </button>
                    <button type="button" className="btn sm" onClick={() => setRating(d)} aria-label={`I drove it: rate ${d.drive.name}`}>
                      I drove it
                    </button>
                    {d.saved && d.drivenCount > 0 && (
                      <button type="button" className="btn sm ghost" onClick={() => void toggleSave(d.drive, d.id)} aria-label={`Unsave ${d.drive.name}`}>
                        Unsave
                      </button>
                    )}
                    <button type="button" className="btn sm ghost sd-remove" onClick={() => void remove(d.id)} aria-label={`Remove ${d.drive.name}`}>
                      Remove
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </details>
      )}
      {rating && <RateDriveDialog drive={rating.drive} id={rating.id} initial={rating.rating} onClose={() => setRating(undefined)} />}
    </>
  );
}
