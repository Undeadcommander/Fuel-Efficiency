/**
 * "Your drives": the drives this driver saved or has driven, newest first. Picking one opens it in place: its rating
 * (changed right there), Plan it, Drove it again and Delete. Also the "Learn my taste" switch, and a suggested change to
 * the road preferences when the ratings point clearly one way. On a phone the picked one opens as a page of its own.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { MIN_TASTE_RATINGS, suggestPreference, type TasteModel } from '../../../engine/drives/taste';
import type { MyDrive } from '../../../shared/api';
import type { SpiritedDrive } from '../../../shared/types';
import { formatMiles } from '../../../shared/units';
import { SwitchRow } from '../../../shell/SwitchRow';
import { Unfold } from '../../../shell/Unfold';
import { useSessionStore } from '../../account/sessionStore';
import { usePreferencesStore } from '../preferencesStore';
import { SAVE_REASON, timesText } from './MyDriveActions';
import { SaveError } from './SaveError';
import { useMyDrives } from './myDrivesStore';
import { RateDriveDialog } from './RateDriveDialog';
import { STAR_WORDS, Stars, Tags } from './RatingFields';
import './saved.css';

const recent = (d: MyDrive) => d.lastDrivenAt ?? d.savedAt ?? d.updatedAt;

/** The signed-in driver's drives in list order (the map numbers them the same way). */
export function useYourDrives(): MyDrive[] {
  const drives = useMyDrives((s) => s.drives);
  return useMemo(() => Object.values(drives).sort((a, b) => recent(b) - recent(a)), [drives]);
}

export function yourDrivesSummary(list: readonly MyDrive[]): string {
  const driven = list.filter((d) => d.drivenCount > 0).length;
  const left = list.length - driven;
  if (!driven) return `${left} still to drive.`;
  return `${driven} driven${left ? `, ${left} still to go` : ''}.`;
}

/** A change the last save refused, and a suggestion from the ratings. Shown above either list. */
export function DriveNotices({ taste }: { taste: TasteModel | undefined }) {
  const dismissed = useMyDrives((s) => s.dismissed);
  const prefs = usePreferencesStore((s) => s.prefs);
  const suggestion = useMemo(() => suggestPreference(taste, prefs, dismissed), [taste, prefs, dismissed]);
  const { dismissSuggestion } = useMyDrives.getState();
  return (
    <>
      <SaveError />
      {suggestion && (
        <div className="alert info sd-suggest" role="note">
          <span>{suggestion.text}</span>
          <span className="row gap-sm">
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
    </>
  );
}

export interface YourDrivesProps {
  list: readonly MyDrive[];
  selectedId?: string;
  onSelect: (id: string) => void;
  onPlan: (drive: SpiritedDrive, id?: string) => void;
  planningId?: string;
  /** On a phone: `rows` is the whole list, `page` the picked drive alone, with its heights (`strip`). */
  as?: 'rows' | 'page';
  strip?: ReactNode;
}

export function YourDrives({ list, selectedId, onSelect, onPlan, planningId, as, strip }: YourDrivesProps) {
  const signedIn = useSessionStore((s) => Boolean(s.session));
  const status = useMyDrives((s) => s.status);
  const [rating, setRating] = useState<MyDrive | undefined>();

  if (!signedIn) {
    return (
      <div className="ws-pad stack">
        <p>Sign in to keep the drives you like, rate the ones you’ve driven, and see them on every device.</p>
        <div>
          <button type="button" className="btn primary" onClick={() => useSessionStore.getState().openPanel(SAVE_REASON)}>
            Sign in
          </button>
        </div>
      </div>
    );
  }
  if (!list.length) {
    return (
      <p className="ws-pad muted" role="status">
        {status === 'loading'
          ? 'Loading your drives…'
          : status === 'error'
            ? 'Your drives couldn’t be loaded. They come back when you’re online again.'
            : 'Nothing here yet. Save a drive under Nearby, or say you drove one.'}
      </p>
    );
  }
  return (
    <>
      <div>
        {list.map((d, i) => (as === 'page' && d.id !== selectedId ? null : (
          <YourDrive
            key={d.id}
            mine={d}
            as={as}
            strip={strip}
            rank={i + 1}
            selected={d.id === selectedId}
            onSelect={onSelect}
            onPlan={onPlan}
            planning={planningId === d.drive.id}
            planDisabled={planningId !== undefined}
            onRate={() => setRating(d)}
          />
        )))}
      </div>
      {as !== 'page' && <Taste list={list} />}
      {rating && <RateDriveDialog drive={rating.drive} id={rating.id} initial={rating.rating} onClose={() => setRating(undefined)} />}
    </>
  );
}

function YourDrive({
  mine,
  as,
  strip,
  rank,
  selected,
  onSelect,
  onPlan,
  planning,
  planDisabled,
  onRate,
}: {
  mine: MyDrive;
  as?: 'rows' | 'page';
  strip?: ReactNode;
  rank: number;
  selected: boolean;
  onSelect: (id: string) => void;
  onPlan: (drive: SpiritedDrive, id?: string) => void;
  planning: boolean;
  planDisabled: boolean;
  onRate: () => void;
}) {
  const [deleting, setDeleting] = useState(false);
  // Closing the row takes back an unanswered "Delete this drive?".
  useEffect(() => {
    if (!selected) setDeleting(false);
  }, [selected]);
  const { rate, markDriven, remove } = useMyDrives.getState();
  const { drive, rating, id } = mine;
  const bodyId = `yd-${id}-body`;
  const titleId = `yd-${id}`;
  const page = as === 'page';
  const open = selected && as !== 'rows';
  const word = rating ? STAR_WORDS[rating.stars] : mine.drivenCount ? 'Not rated' : 'To drive';
  const meta = `${formatMiles(drive.route.lengthM)}, ${mine.drivenCount ? `driven ${timesText(mine.drivenCount)}` : 'saved'}`;
  return (
    <article className={page ? 'ws-pad stack dr-page' : 'dr'} aria-labelledby={titleId} aria-current={selected ? 'true' : undefined} data-drive-id={id}>
      {page ? (
        <>
          <h1 className="ws-title" id={titleId} tabIndex={-1} data-peek>
            {drive.name}
          </h1>
          <p className="dr-page-meta">
            {meta} <span className="dr-word">{word}</span>
          </p>
        </>
      ) : (
        <h2 className="dr-head">
          <button type="button" className="dr-row" aria-expanded={as === 'rows' ? undefined : selected} aria-controls={open ? bodyId : undefined} onClick={() => onSelect(id)}>
            <span className="dr-num" aria-hidden>
              {rank}
            </span>
            <span className="dr-row-text">
              <span className="dr-name" id={titleId}>
                {drive.name}
              </span>
              <span className="dr-meta">{meta}</span>
            </span>
            <span className="dr-word">{word}</span>
          </button>
        </h2>
      )}
      <Unfold open={open}>
        <div className={page ? 'stack' : 'dr-body stack'} id={bodyId}>
          {mine.drivenCount > 0 && (
            <>
              <Stars value={rating?.stars} onChange={(stars) => void rate(id, { stars, tags: rating?.tags ?? [] })} />
              {rating && <Tags value={rating.tags} onChange={(tags) => void rate(id, { stars: rating.stars, tags })} />}
            </>
          )}
          {deleting ? (
            <div className="stack gap-sm" role="group" aria-label={`Delete ${drive.name}?`}>
              <p>Delete this drive{mine.drivenCount ? ' and its rating' : ''} from your list?</p>
              <div className="dr-actions">
                <button type="button" className="btn danger" onClick={() => void remove(id)}>
                  Delete it
                </button>
                <button type="button" className="btn" onClick={() => setDeleting(false)}>
                  Keep it
                </button>
              </div>
            </div>
          ) : (
            <div className="dr-actions">
              <button type="button" className="btn primary" disabled={planDisabled} onClick={() => onPlan(drive, id)} aria-label={`Plan this drive: ${drive.name}`}>
                {planning ? 'Planning…' : 'Plan it'}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => (rating ? void markDriven(drive, rating, id) : onRate())}
                aria-label={rating ? `Drove it again: ${drive.name}` : `I drove it: rate ${drive.name}`}
              >
                {rating ? 'Drove it again' : 'I drove it'}
              </button>
              <button type="button" className="btn icon" onClick={() => setDeleting(true)} aria-label={`Delete ${drive.name}`} title="Delete">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M4 7h16M10 4h4M6.5 7l1 13h9l1-13M10 11v5M14 11v5" />
                </svg>
              </button>
            </div>
          )}
          {strip}
        </div>
      </Unfold>
    </article>
  );
}

function Taste({ list }: { list: readonly MyDrive[] }) {
  const learning = useMyDrives((s) => s.learning);
  const resetAt = useMyDrives((s) => s.resetAt);
  const learnedFrom = list.filter((d) => d.rating && d.rating.at > resetAt).length;
  const toGo = Math.max(0, MIN_TASTE_RATINGS - learnedFrom);
  const { setLearning, resetTaste } = useMyDrives.getState();
  return (
    <div className="yd-taste">
      <SwitchRow
        title="Learn my taste"
        detail={
          !learning
            ? 'Your ratings don’t change the order'
            : toGo > 0
              ? `Rate ${toGo} more ${toGo === 1 ? 'drive' : 'drives'} to start`
              : `Your ${learnedFrom} ratings nudge which drives rank first`
        }
        checked={learning}
        onChange={setLearning}
      />
      {learning && learnedFrom > 0 && (
        <button type="button" className="text-link" onClick={resetTaste}>
          Forget what it learned
        </button>
      )}
    </div>
  );
}
