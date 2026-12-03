/**
 * WORKSTREAM A owns src/features/coach/**. STUB: replace with the personalized
 * coaching report (uses buildCoachReport(vehicle, style)).
 */
import { useAppStore } from '../../state/store';
import { buildCoachReport } from '../../engine/coach';

export function CoachPanel() {
  const vehicle = useAppStore((s) => s.vehicle);
  const style = useAppStore((s) => s.style);
  if (!vehicle) return null;
  const report = buildCoachReport(vehicle, style);
  return (
    <section className="card">
      <h2>{report.headline}</h2>
      <p>{report.overview}</p>
    </section>
  );
}
