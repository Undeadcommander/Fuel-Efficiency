/** The last change to a saved or rated drive that did not go through. */
import { useMyDrives } from './myDrivesStore';

export function SaveError() {
  const error = useMyDrives((s) => s.error);
  if (!error) return null;
  return (
    <div className="alert danger" role="alert">
      <span className="grow">{error}</span>
      <button type="button" className="btn sm ghost" onClick={useMyDrives.getState().clearError}>
        Dismiss
      </button>
    </div>
  );
}
