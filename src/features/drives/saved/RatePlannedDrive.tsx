/** On the plan screen, after planning a spirited drive: save it, or say you drove it and rate it. */
import { useAppStore } from '../../../state/store';
import { DroveItButton, SaveButton } from './MyDriveActions';
import { useMyDrives } from './myDrivesStore';
import { SaveError } from './SaveError';

export function RatePlannedDrive() {
  const last = useMyDrives((s) => s.lastPlanned);
  const start = useAppStore((s) => s.fixedPath?.[0]);
  const rated = useMyDrives((s) => (last ? Boolean(s.drives[last.id]?.rating) : false));
  const p0 = last?.drive.route.points[0];
  // Only while the plan on screen is that drive (planning something else replaces the fixed path).
  if (!last || !start || !p0 || Math.abs(start.lat - p0.lat) > 1e-5 || Math.abs(start.lng - p0.lng) > 1e-5) return null;
  return (
    <div className="sd-planned" role="region" aria-label="This drive">
      <p>
        <strong>{last.drive.name}.</strong>{' '}
        {rated ? 'Drove it again? Update your rating any time.' : 'Once you’ve driven it, rate it so we can find more roads you enjoy.'}
      </p>
      <div className="row gap-sm wrap">
        <SaveButton drive={last.drive} id={last.id} />
        <DroveItButton drive={last.drive} id={last.id} />
      </div>
      <SaveError />
    </div>
  );
}
