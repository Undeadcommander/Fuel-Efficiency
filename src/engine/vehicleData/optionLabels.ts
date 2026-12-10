/**
 * Tell apart fueleconomy.gov options that share an identical menu label. WORKSTREAM A.
 *
 * The options menu often lists several versions with the same text (e.g. two "Auto (S6), 4 cyl, 2.5 L" for a Mazda3)
 * that differ only in record fields (turbo, cylinder deactivation, mild hybrid, start-stop, MPG). Pure: callers pass
 * in whatever records they managed to load.
 */
import type { VehicleOption } from '../../shared/api';
import type { EpaVehicleRecord, Powertrain } from '../../shared/types';
import { parsePowertrain } from './epaParsing';

const POWERTRAIN_TRAIT: Partial<Record<Powertrain, string>> = {
  hybrid: 'Hybrid',
  'plugin-hybrid': 'Plug-in hybrid',
  'extended-range-ev': 'Extended-range EV',
  'flex-fuel': 'Flex-fuel',
  diesel: 'Diesel',
  cng: 'CNG',
  electric: 'Electric',
  hydrogen: 'Hydrogen',
};

/** Distinguishing traits of a record, in display priority order. */
function traitsOf(record: EpaVehicleRecord): string[] {
  const parsed = parsePowertrain(record);
  const traits: string[] = [];
  const pt = POWERTRAIN_TRAIT[parsed.powertrain];
  if (pt) traits.push(pt);
  if (parsed.mildHybrid) traits.push('Mild hybrid');
  if (record.turbo) traits.push('Turbo');
  if (record.supercharged) traits.push('Supercharged');
  if (record.cylinderDeactivation) traits.push('Cylinder deactivation');
  if (record.startStop) traits.push('Start-stop');
  return traits;
}

function ratingOf(record: EpaVehicleRecord): string | undefined {
  if (!(record.combinedMpg > 0)) return undefined;
  const unit = parsePowertrain(record).powertrain === 'electric' ? 'MPGe' : 'MPG';
  return `${Math.round(record.combinedMpg)} ${unit}`;
}

const key = (label: string) => label.trim().toLowerCase();

/** True when `labels[i]` equals another entry's label (case-insensitive). */
function collides(labels: string[], i: number): boolean {
  const k = key(labels[i]);
  return labels.some((l, j) => j !== i && key(l) === k);
}

/**
 * Same order, ids and other fields; only labels inside groups of identical labels change:
 * 1. add the traits that are not shared by every member (" · Turbo · Cylinder deactivation"),
 * 2. if still not distinct, add the combined rating (" · 30 MPG"),
 * 3. if still not distinct (or a record is missing), add " · EPA #<id>".
 */
export function disambiguateOptions(
  options: VehicleOption[],
  records: ReadonlyMap<number, EpaVehicleRecord>,
): VehicleOption[] {
  const groups = new Map<string, number[]>();
  options.forEach((o, i) => {
    const k = key(o.label);
    const list = groups.get(k);
    if (list) list.push(i);
    else groups.set(k, [i]);
  });

  const labels = options.map((o) => o.label);
  for (const indexes of groups.values()) {
    if (indexes.length < 2) continue;

    // Members we have no record for can only be told apart by id.
    const known = indexes.filter((i) => records.has(options[i].id));
    for (const i of indexes) if (!records.has(options[i].id)) labels[i] = `${labels[i]} · EPA #${options[i].id}`;

    // 1. Traits that differ within the group.
    const traits = new Map<number, string[]>(known.map((i) => [i, traitsOf(records.get(options[i].id)!)]));
    const shared = new Set(
      (traits.get(known[0]) ?? []).filter((t) => known.every((i) => traits.get(i)!.includes(t))),
    );
    for (const i of known) {
      const shown = traits.get(i)!.filter((t) => !shared.has(t));
      if (shown.length) labels[i] = `${labels[i]} · ${shown.join(' · ')}`;
    }

    // 2. Combined rating.
    if (known.some((i) => collides(known.map((j) => labels[j]), known.indexOf(i)))) {
      for (const i of known) {
        const rating = ratingOf(records.get(options[i].id)!);
        if (rating) labels[i] = `${labels[i]} · ${rating}`;
      }
    }

    // 3. Whatever is still ambiguous gets its EPA id.
    const knownLabels = known.map((j) => labels[j]);
    known.forEach((i, n) => {
      if (collides(knownLabels, n)) labels[i] = `${labels[i]} · EPA #${options[i].id}`;
    });
  }

  return options.map((o, i) => (labels[i] === o.label ? o : { ...o, label: labels[i] }));
}
