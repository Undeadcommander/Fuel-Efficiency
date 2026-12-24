/** Whether a route's stop signs and lights are still on their way (as opposed to unavailable). */
import { useMemo } from 'react';
import type { RouteCandidate } from '../../shared/types';
import { controlsMissing, enrichmentKey, useAppStore, useEnrichmentStatus } from '../../state/store';

export function useControlsLoading(route: RouteCandidate | undefined): boolean {
  const departAt = useAppStore((s) => s.departAt);
  // While routes stream in, only the first is looked up at once; the others follow when the last one has arrived.
  const streaming = useAppStore((s) => Boolean(s.routes.streaming));
  const missing = route !== undefined && (route.trafficControls === undefined || controlsMissing(route));
  const key = useMemo(() => (missing ? enrichmentKey(route, departAt) : ''), [missing, route, departAt]);
  const pending = useEnrichmentStatus((s) => key !== '' && s.pending.has(key));
  return missing && (streaming || pending);
}
