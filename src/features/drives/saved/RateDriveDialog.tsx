/** "I drove it": 1-5 stars plus quick tags. The rating feeds "Your taste" (src/engine/drives/taste.ts). */
import { useEffect, useId, useRef, useState } from 'react';
import { DRIVE_TAGS, type DriveRating, type DriveTag } from '../../../shared/api';
import type { SpiritedDrive } from '../../../shared/types';
import { useMyDrives } from './myDrivesStore';

export const TAG_LABEL: Record<DriveTag, string> = {
  'great-roads': 'Great roads',
  scenic: 'Scenic',
  'too-busy': 'Too busy',
  'rough-surface': 'Rough surface',
  police: 'Police around',
  'too-many-stops': 'Too many stops',
  'too-much-for-car': 'Too much for my car',
};

const STAR_WORDS = ['', 'Not for me', 'Meh', 'Good', 'Great', 'Loved it'] as const;

export function RateDriveDialog({
  drive,
  id,
  initial,
  onClose,
}: {
  drive: SpiritedDrive;
  /** The MyDrive id when rating a stored copy (defaults to the drive's own key). */
  id?: string;
  initial?: DriveRating;
  onClose: () => void;
}) {
  const [stars, setStars] = useState<DriveRating['stars'] | undefined>(initial?.stars);
  const [tags, setTags] = useState<DriveTag[]>(initial?.tags ?? []);
  const [saving, setSaving] = useState(false);
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const returnFocus = document.activeElement as HTMLElement | null;
    heading.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      returnFocus?.focus?.();
    };
  }, [onClose]);

  const save = async () => {
    if (!stars) return;
    setSaving(true);
    await useMyDrives.getState().markDriven(drive, { stars, tags }, id);
    setSaving(false);
    onClose();
  };

  return (
    <div className="account-scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="account-dialog card stack sd-rate" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} ref={heading} tabIndex={-1}>
          How was {drive.name}?
        </h2>
        <fieldset className="sd-rate-stars">
          <legend className="eyebrow">Your rating</legend>
          <div className="row gap-xs">
            {([1, 2, 3, 4, 5] as const).map((n) => (
              <label key={n} className={`sd-star ${stars && n <= stars ? 'on' : ''}`} title={STAR_WORDS[n]}>
                <input type="radio" name={`${titleId}-stars`} value={n} checked={stars === n} onChange={() => setStars(n)} className="sr-only" />
                <span aria-hidden>★</span>
                <span className="sr-only">
                  {n} {n === 1 ? 'star' : 'stars'}: {STAR_WORDS[n]}
                </span>
              </label>
            ))}
          </div>
          <p className="subtle sd-rate-word" aria-live="polite">
            {stars ? STAR_WORDS[stars] : 'Pick 1 to 5 stars.'}
          </p>
        </fieldset>
        <fieldset className="sd-rate-tags">
          <legend className="eyebrow">Anything to add? (optional)</legend>
          <div className="row gap-xs wrap">
            {DRIVE_TAGS.map((t) => {
              const on = tags.includes(t);
              return (
                <label key={t} className={`chip sd-tag ${on ? 'on' : ''}`}>
                  <input
                    type="checkbox"
                    className="sr-only"
                    checked={on}
                    onChange={() => setTags((cur) => (on ? cur.filter((x) => x !== t) : [...cur, t]))}
                  />
                  {TAG_LABEL[t]}
                </label>
              );
            })}
          </div>
        </fieldset>
        <p className="subtle">Your ratings teach the app which roads you like. You can turn that off in Your drives.</p>
        <div className="row gap-sm account-dialog-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={!stars || saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save rating'}
          </button>
        </div>
      </div>
    </div>
  );
}
