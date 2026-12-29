/**
 * Helpers shared by the routing providers (TomTom, OSRM, Open-Meteo, Photon):
 * HTTP with time-outs, circuit breaker, caches, pacing, route labels,
 * de-duplication, section utilities, and rough fuel/curviness estimates.
 * Nothing here logs URLs, because TomTom URLs carry the API key.
 */
export { breakerOpen, breakerRemainingS, resetBreakers } from './routingShared/breaker';
export { fetchBinary, fetchJson, redactUrl, UpstreamError, USER_AGENT } from './routingShared/http';
export { mapLimit, SharedInflight, TtlLru } from './routingShared/cache';
export { MinInterval, WindowPacer, type PacerPriority } from './routingShared/pacer';
export {
  cardinal,
  labelFromShares,
  normalizeRef,
  roadShares,
  shortRoadName,
  uniquifyLabels,
  type RoadStretch,
} from './routingShared/labels';
export { dedupeRoutes, overlapFraction, sameRoute, type OverlapScratch } from './routingShared/geometry';
export {
  buildRoadSections,
  completeSpeedLimits,
  DEFAULT_LIMIT_MS,
  mergeIntervals,
  roadKindAt,
  type Interval,
} from './routingShared/sections';
export { curviness, hashString, roughFuelUse } from './routingShared/estimates';
