/** Save and "I drove it" for one drive. Both need an account; signed out, they open sign-in first. */
import { useMemo, useState } from 'react';
import { driveKey } from '../../../shared/myDrive';
import type { SpiritedDrive } from '../../../shared/types';
import { requireAccount, useMyDrives } from './myDrivesStore';
import { RateDriveDialog } from './RateDriveDialog';
import './saved.css';

export const SAVE_REASON = 'Sign in to save drives, rate the ones you’ve driven, and keep them on every device.';

/** `id`: the MyDrive id when `drive` is a stored copy (defaults to the drive's own key). */
interface ActionProps {
  drive: SpiritedDrive;
  id?: string;
}

function useMine({ drive, id: givenId }: ActionProps) {
  const id = useMemo(() => givenId ?? driveKey(drive), [drive, givenId]);
  return { id, mine: useMyDrives((s) => s.drives[id]) };
}

export function SaveButton(props: ActionProps) {
  const { id, mine } = useMine(props);
  const saved = Boolean(mine?.saved);
  return (
    <button
      type="button"
      className="btn sd-save"
      aria-pressed={saved}
      aria-label={`${saved ? 'Saved' : 'Save'}: ${props.drive.name}`}
      onClick={() => requireAccount(SAVE_REASON, () => void useMyDrives.getState().toggleSave(props.drive, id))}
    >
      {saved ? 'Saved' : 'Save'}
    </button>
  );
}

export function DroveItButton(props: ActionProps) {
  const { id, mine } = useMine(props);
  const [rating, setRating] = useState(false);
  return (
    <div className="sd-drove">
      <button
        type="button"
        className="btn"
        onClick={() => requireAccount(SAVE_REASON, () => setRating(true))}
        aria-label={`I drove it: rate ${props.drive.name}`}
      >
        {mine?.drivenCount ? 'I drove it again' : 'I drove it'}
      </button>
      {mine && mine.drivenCount > 0 && (
        <span className="muted">
          Driven {timesText(mine.drivenCount)}
          {mine.rating ? `, rated ${mine.rating.stars} of 5` : ''}
        </span>
      )}
      {rating && <RateDriveDialog drive={props.drive} id={id} initial={mine?.rating} onClose={() => setRating(false)} />}
    </div>
  );
}

/** "once", "twice", "4 times" */
export const timesText = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
