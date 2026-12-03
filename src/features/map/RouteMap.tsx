/**
 * WORKSTREAM B owns src/features/map/**. STUB: replace with the Leaflet map.
 * RouteMapProps is a contract used by workstream C (DrivePlanView): keep every
 * existing prop working; adding optional props is fine.
 */
import type { DrivingCue, LatLng, RouteCandidate, Waypoint } from '../../shared/types';

export interface RouteMapProps {
  /** Candidate routes to draw; the selected one is emphasized. */
  routes?: RouteCandidate[];
  selectedRouteId?: string;
  onSelectRoute?: (routeId: string) => void;
  /** Driving cues to draw as markers along the selected route. */
  cues?: DrivingCue[];
  activeCueId?: string;
  onCueClick?: (cueId: string) => void;
  waypoints?: Waypoint[];
  /** When set, clicking the map reports the clicked point (planner adds a waypoint). */
  onMapClick?: (p: LatLng) => void;
  /** Overlay live traffic-flow tiles. */
  showTraffic?: boolean;
  /** CSS height, default 420px. */
  height?: number | string;
  className?: string;
}

export function RouteMap({ routes = [], cues = [], height = 420, className }: RouteMapProps) {
  return (
    <div className={`map-placeholder ${className ?? ''}`} style={{ height }}>
      Map stub · {routes.length} routes · {cues.length} cues
    </div>
  );
}
