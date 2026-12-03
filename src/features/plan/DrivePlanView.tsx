/**
 * WORKSTREAM C owns src/features/plan/**. STUB: replace with route comparison,
 * cue timeline, speed/elevation chart, and the map with cue markers.
 */
import { useAppStore } from '../../state/store';
import { RouteMap } from '../map/RouteMap';

export function DrivePlanView() {
  const scored = useAppStore((s) => s.routes.scored);
  const plan = useAppStore((s) => s.plan);
  return (
    <section className="card">
      <h2>Your drive plan</h2>
      <RouteMap routes={scored.map((r) => r.route)} selectedRouteId={plan?.routeId} cues={plan?.cues} />
      <ul>
        {plan?.summary.map((s) => <li key={s}>{s}</li>)}
      </ul>
    </section>
  );
}
