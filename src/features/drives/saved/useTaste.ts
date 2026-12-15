/** The signed-in driver's taste model from their ratings, or undefined (signed out, learning off, no ratings). */
import { useMemo } from 'react';
import { learnTaste, type TasteModel } from '../../../engine/drives/taste';
import { useSessionStore } from '../../account/sessionStore';
import { useMyDrives } from './myDrivesStore';

export function useTasteModel(): TasteModel | undefined {
  const signedIn = useSessionStore((s) => Boolean(s.session));
  const drives = useMyDrives((s) => s.drives);
  const learning = useMyDrives((s) => s.learning);
  const resetAt = useMyDrives((s) => s.resetAt);
  return useMemo(() => {
    if (!signedIn || !learning) return undefined;
    const rated = Object.values(drives)
      .filter((d) => d.rating && d.rating.at > resetAt)
      .map((d) => ({ id: d.id, character: d.drive.character, lengthM: d.drive.route.lengthM, rating: d.rating! }));
    return rated.length ? learnTaste(rated) : undefined;
  }, [signedIn, learning, resetAt, drives]);
}
