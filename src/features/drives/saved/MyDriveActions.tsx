/** Save and "I drove it" for one drive card. Both need an account; signed out, they open sign-in first. */
import { useMemo, useState } from 'react';
import { driveKey } from '../../../shared/myDrive';
import type { SpiritedDrive } from '../../../shared/types';
import '../../account/account.css';
import { requireAccount, useMyDrives } from './myDrivesStore';
import { RateDriveDialog } from './RateDriveDialog';
import './saved.css';

export const SAVE_REASON = 'Sign in to save drives, rate the ones you’ve driven, and keep them on every device.';

/** `id`: the MyDrive id when `drive` is a stored copy (defaults to the drive's own key). */
export function MyDriveActions({ drive, id: givenId }: { drive: SpiritedDrive; id?: string }) {
  const id = useMemo(() => givenId ?? driveKey(drive), [drive, givenId]);
  const mine = useMyDrives((s) => s.drives[id]);
  const [rating, setRating] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`btn sd-save ${mine?.saved ? 'on' : ''}`}
        aria-pressed={Boolean(mine?.saved)}
        aria-label={`${mine?.saved ? 'Saved' : 'Save'}: ${drive.name}`}
        onClick={() => requireAccount(SAVE_REASON, () => void useMyDrives.getState().toggleSave(drive, id))}
      >
        <span aria-hidden>{mine?.saved ? '★' : '☆'}</span> {mine?.saved ? 'Saved' : 'Save'}
      </button>
      <button type="button" className="btn" onClick={() => requireAccount(SAVE_REASON, () => setRating(true))} aria-label={`I drove it: rate ${drive.name}`}>
        I drove it
      </button>
      {mine && mine.drivenCount > 0 && (
        <span className="subtle sd-driven-note">
          Driven {mine.drivenCount === 1 ? 'once' : `${mine.drivenCount}×`}
          {mine.rating ? ` · you rated it ${mine.rating.stars}★` : ''}
        </span>
      )}
      {rating && <RateDriveDialog drive={drive} id={id} initial={mine?.rating} onClose={() => setRating(false)} />}
    </>
  );
}
