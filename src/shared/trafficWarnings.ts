/** What a plan says when stop signs and lights are missing. Shared: the app drops these again once a retry brings them. */
export const TRAFFIC_CONTROLS_WARNING =
  'Stop signs and traffic lights could not be loaded for this route; stop estimates use turn data only.';
/** Some candidates have their stop signs and lights, others don't: don't make it sound like the shown route failed. */
export const TRAFFIC_CONTROLS_PARTIAL_WARNING =
  'Stop signs and traffic lights could not be loaded for part of the route or some route options; stop estimates there use turn data only. Refresh to try again.';
export const TRAFFIC_CONTROLS_SKIPPED_WARNING =
  'Stop signs and traffic lights were skipped on some long stretches to keep planning fast; stop estimates there use turn data only. Refresh to load more.';

export const CONTROLS_WARNINGS: ReadonlySet<string> = new Set([
  TRAFFIC_CONTROLS_WARNING,
  TRAFFIC_CONTROLS_PARTIAL_WARNING,
  TRAFFIC_CONTROLS_SKIPPED_WARNING,
]);
