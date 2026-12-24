/** The stars and quick tags of a drive's rating: in the rating dialog, and in place under Your drives. */
import { useId } from 'react';
import { DRIVE_TAGS, type DriveRating, type DriveTag } from '../../../shared/api';

export const TAG_LABEL: Record<DriveTag, string> = {
  'great-roads': 'Great roads',
  scenic: 'Scenic',
  'too-busy': 'Too busy',
  'rough-surface': 'Rough surface',
  police: 'Police around',
  'too-many-stops': 'Too many stops',
  'too-much-for-car': 'Too much for my car',
};
export const STAR_WORDS = ['', 'Not for me', 'Meh', 'Good', 'Great', 'Loved it'] as const;

export function Stars({ value, onChange }: { value?: DriveRating['stars']; onChange: (n: DriveRating['stars']) => void }) {
  const name = useId();
  return (
    <div className="sd-stars" role="radiogroup" aria-label="Your rating">
      {([1, 2, 3, 4, 5] as const).map((n) => (
        <label key={n} className={value && n <= value ? 'is-on' : undefined} title={STAR_WORDS[n]}>
          <input type="radio" name={name} value={n} checked={value === n} onChange={() => onChange(n)} className="sr-only" />
          <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden>
            <path d="M12 2.6l2.9 6 6.5.9-4.7 4.6 1.1 6.5L12 17.5l-5.8 3.1 1.1-6.5L2.6 9.5l6.5-.9z" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
          <span className="sr-only">
            {n} {n === 1 ? 'star' : 'stars'}: {STAR_WORDS[n]}
          </span>
        </label>
      ))}
    </div>
  );
}

export function Tags({ value, onChange }: { value: readonly DriveTag[]; onChange: (tags: DriveTag[]) => void }) {
  return (
    <div className="pf-chips" role="group" aria-label="What it was like">
      {DRIVE_TAGS.map((t) => {
        const on = value.includes(t);
        return (
          <button key={t} type="button" className="pill" aria-pressed={on} onClick={() => onChange(on ? value.filter((x) => x !== t) : [...value, t])}>
            {TAG_LABEL[t]}
          </button>
        );
      })}
    </div>
  );
}
