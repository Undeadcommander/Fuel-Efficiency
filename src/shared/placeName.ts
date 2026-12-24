/** Short names for waypoint labels, for places with little room (top bar, plan title). */

/** "123 Main St, Los Gatos, CA 95030" -> "Los Gatos"; "Current location (…)" -> "Current location". */
export function shortPlace(label: string | undefined): string {
  const text = (label ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (!text) return '';
  const parts = text.split(',').map((p) => p.trim()).filter(Boolean);
  // A coordinate pair or a single name stays whole; a street address is best known by its town.
  if (parts.length > 1 && /^-?\d+(\.\d+)?$/.test(parts[0])) return text;
  if (parts.length > 2 && /^\d+\w?\s+\D/.test(parts[0])) return parts[1];
  return parts[0] ?? text;
}
