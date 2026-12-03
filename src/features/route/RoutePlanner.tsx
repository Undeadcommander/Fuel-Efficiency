/**
 * WORKSTREAM B owns src/features/route/**. STUB: replace with the planner
 * (location gate + unsupported-area banner, address search, click-to-add
 * waypoints on the map, reorder/remove stops, GPX import, departure time,
 * "Plan my drive" button that calls the store's planRoutes()).
 */
import { useAppStore } from '../../state/store';
import { RouteMap } from '../map/RouteMap';

export function RoutePlanner() {
  const waypoints = useAppStore((s) => s.waypoints);
  const setWaypoints = useAppStore((s) => s.setWaypoints);
  const planRoutes = useAppStore((s) => s.planRoutes);
  return (
    <section className="card">
      <h2>Plan your route</h2>
      <RouteMap waypoints={waypoints} />
      <button
        className="btn primary"
        onClick={() => {
          setWaypoints([
            { id: 'a', kind: 'start', label: 'Palo Alto, CA', lat: 37.4419, lng: -122.143 },
            { id: 'b', kind: 'end', label: 'San Mateo, CA', lat: 37.5507, lng: -122.3138 },
          ]);
          void planRoutes();
        }}
      >
        Plan sample drive
      </button>
    </section>
  );
}
