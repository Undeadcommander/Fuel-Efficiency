/** On the plan screen, after planning a spirited drive: save it, or say you drove it and rate it. */
import { useAppStore } from '../../../state/store';
import { MyDriveActions } from './MyDriveActions';
import { useMyDrives } from './myDrivesStore';

export function RatePlannedDrive() {
  const last = useMyDrives((s) => s.lastPlanned);
  const start = useAppStore((s) => s.fixedPath?.[0]);
  const rated = useMyDrives((s) => (last ? Boolean(s.drives[last.id]?.rating) : false));
  const p0 = last?.drive.route.points[0];
  // Only while the plan on screen is that drive (planning something else replaces the fixed path).
  if (!last || !start || !p0 || Math.abs(start.lat - p0.lat) > 1e-5 || Math.abs(start.lng - p0.lng) > 1e-5) return null;
  return (
    <div className="card sd-planned row gap-sm wrap" role="region" aria-label="This spirited drive">
      <span className="sd-grow">
        <strong>{last.drive.name}</strong>
        <span className="subtle">
          {rated
            ? ' · Drove it again? Update your rating any time.'
            : ' · Drove it? Rate it so we can find more roads like the ones you enjoy.'}
        </span>
      </span>
      <MyDriveActions drive={last.drive} id={last.id} />
    </div>
  );
}
