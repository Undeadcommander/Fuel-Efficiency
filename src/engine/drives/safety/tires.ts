/**
 * Which tires the risk score assumes, and how much grip they keep in cold, wet and snow.
 *
 * The owner's choice in "Tune for my car" (all-season, performance, winter or all-terrain) wins. Unset (or "stock") means the tires the car came with; no data source
 * says which tires each car ships with, so stock is the class-typical type: performance tires on sports cars,
 * all-season on everything else (pickups included). That guess is always labeled as typical, never as fact.
 */
import type { VehicleProfile } from '../../../shared/types';

export type TireKind = 'performance' | 'all-season' | 'winter' | 'all-terrain';

export interface TireAssumption {
  kind: TireKind;
  /** 'owner' = set in Tune for my car; 'class-typical' = stock tires guessed from the car's class. */
  source: 'owner' | 'class-typical';
  /** e.g. "Winter tires (you set this)" or "Stock tires: performance, typical for a sports car". */
  label: string;
}

const KIND_TEXT: Record<TireKind, string> = {
  performance: 'performance (summer)',
  'all-season': 'all-season',
  winter: 'winter',
  'all-terrain': 'all-terrain',
};

export function tireAssumption(v: VehicleProfile): TireAssumption {
  const owner = v.tuning?.tires;
  if (owner && owner !== 'stock') {
    const text = KIND_TEXT[owner];
    return { kind: owner, source: 'owner', label: `${text.charAt(0).toUpperCase()}${text.slice(1)} tires (you set this)` };
  }
  const kind: TireKind = v.vehicleClass === 'sports' ? 'performance' : 'all-season';
  const classText = v.vehicleClass === 'sports' ? 'a sports car' : 'this kind of car';
  return { kind, source: 'class-typical', label: `Stock tires: ${KIND_TEXT[kind]}, typical for ${classText}` };
}

export const tireKindText = (k: TireKind) => KIND_TEXT[k];

/**
 * 0..1 loss of grip from tire temperature: summer/performance compounds harden below ~7 °C (45 °F) and are close to
 * useless near freezing; all-season tires lose a little near freezing; winter tires are made for it.
 */
export function coldGripLoss(kind: TireKind, tempC: number): number {
  switch (kind) {
    case 'performance':
      return tempC >= 10 ? 0 : tempC >= 7 ? (10 - tempC) / 3 * 0.25 : tempC >= 2 ? 0.25 + ((7 - tempC) / 5) * 0.5 : 0.85;
    case 'all-season':
    case 'all-terrain':
      return tempC >= 4 ? 0 : tempC >= -2 ? ((4 - tempC) / 6) * 0.25 : 0.3;
    case 'winter':
      return 0;
  }
}

/** 0..1 how badly these tires cope with snow or slush on the road. */
export function snowGripLoss(kind: TireKind): number {
  return kind === 'performance' ? 1 : kind === 'winter' ? 0.25 : kind === 'all-terrain' ? 0.5 : 0.65;
}
