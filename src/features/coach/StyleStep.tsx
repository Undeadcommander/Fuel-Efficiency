/** Lazy-loaded Driving Style step (StyleSelector + CoachPanel in a single chunk). */
import { CoachPanel } from './CoachPanel';
import { StyleSelector } from './StyleSelector';

export function StyleStep() {
  return (
    <>
      <StyleSelector />
      <CoachPanel />
    </>
  );
}
