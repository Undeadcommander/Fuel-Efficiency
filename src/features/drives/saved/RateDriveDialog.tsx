/** "I drove it": 1-5 stars plus quick tags. The rating feeds "Your taste" (src/engine/drives/taste.ts). */
import { useState } from 'react';
import type { DriveRating, DriveTag } from '../../../shared/api';
import type { SpiritedDrive } from '../../../shared/types';
import { Dialog } from '../../../shell/Dialog';
import { useMyDrives } from './myDrivesStore';
import { STAR_WORDS, Stars, Tags } from './RatingFields';
import '../../../styles/later.css';
import './saved.css';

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

  const save = async () => {
    if (!stars) return;
    setSaving(true);
    await useMyDrives.getState().markDriven(drive, { stars, tags }, id);
    setSaving(false);
    onClose();
  };

  return (
    <Dialog title={`How was ${drive.name}?`} intro="Your ratings teach the app which roads you like. You can turn that off in Your drives." onClose={onClose}>
      <div className="stack">
        <Stars value={stars} onChange={setStars} />
        <p className="muted sd-rate-word" aria-live="polite">
          {stars ? STAR_WORDS[stars] : 'Pick 1 to 5 stars.'}
        </p>
        <Tags value={tags} onChange={setTags} />
        <div className="dr-actions">
          <button type="button" className="btn primary" disabled={!stars || saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save rating'}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Dialog>
  );
}
