/**
 * Display names for fueleconomy.gov model strings. WORKSTREAM A.
 *
 * EPA names describe the listing, not the car people know: "3 5-Door 2WD" is a Mazda3 Hatchback, "Civic 4Dr" a
 * Civic Sedan. These helpers only change what is shown; menus, caches and lookups keep the raw EPA string.
 *
 * Door counts: 3- and 5-door cars are hatchbacks; 4-door cars are sedans and 2-door cars coupes, except MINI
 * (whose "2 Door"/"4 Door" Hardtops are hatchbacks). SUVs keep "2-Door"/"4-Door" (a "Wrangler 4dr" is no sedan).
 */

export type EpaClassKind = 'car' | 'wagon' | 'suv' | 'pickup' | 'van' | 'other';

/** Broad kind of an EPA `VClass` ("Midsize Cars", "Small Sport Utility Vehicle 4WD", ...); undefined when unknown. */
export function classKind(vehicleClass?: string): EpaClassKind | undefined {
  const c = (vehicleClass ?? '').toLowerCase().trim();
  if (!c) return undefined;
  if (c.includes('pickup')) return 'pickup';
  if (c.includes('van')) return 'van';
  if (c.includes('sport utility') || c.includes('special purpose')) return 'suv';
  if (c.includes('station wagon')) return 'wagon';
  if (c.includes('car') || c.includes('two seater')) return 'car';
  return 'other';
}

/** Nameplates that are SUVs/off-roaders, for when only the model name is known (live menus). */
const SUV_NAMEPLATE =
  /\b(wrangler|bronco|vitara|sidekick|samurai|jimny|freelander|defender|4runner|blazer|tracker|trooper|rodeo|amigo|pathfinder|xterra|g-?class|land cruiser|gladiator|grenadier|cherokee|liberty|wagoneer|rav4|cr-?v|cx-\d+|escape|explorer|tahoe|suburban|yukon)\b/i;

function guessKind(model: string): EpaClassKind {
  if (/\bpickup\b|\bcab\b|\bchassis\b/i.test(model)) return 'pickup';
  if (/\bvan\b/i.test(model)) return 'van';
  if (SUV_NAMEPLATE.test(model)) return 'suv';
  return 'car';
}

/** "5-Door", "5 Door", "5Dr", "4DR", "(3-Door)", "2-Dr"... */
const DOOR_TOKEN = /\(?\b([2-5])\s*-?\s*(?:door|dr)\b\)?/gi;
const BODY_WORD = /\b(sedan|coupe|hatchback|wagon|convertible|roadster|cabrio\w*|spyder|spider|sportback|liftback|fastback)\b/i;

/** Mazda's numbered nameplates are "Mazda3", "Mazda6"...; EPA lists them as "3", "6". */
function mazdaPrefix(make: string, model: string): string {
  if (!/^mazda$/i.test(make.trim())) return model;
  return model.replace(/^([2356])(?=\s|$)/, 'Mazda$1');
}

/**
 * Cleaned display name for a raw EPA model string.
 * `vehicleClass` is the EPA `VClass` when known (records, the static catalog); without it the kind is guessed
 * from the name, which is enough for current model years.
 *
 *   ("Mazda", "3 5-Door 2WD", "Midsize Cars")  -> "Mazda3 Hatchback"
 *   ("Mazda", "3 4-Door 4WD")                  -> "Mazda3 Sedan AWD"
 *   ("Honda", "Civic 5Dr")                     -> "Civic Hatchback"
 *   ("Jeep", "Wrangler 4dr 4WD")               -> "Wrangler 4-Door 4WD"
 *   ("MINI", "Cooper Hardtop 2 door")          -> "Cooper Hardtop 2-Door"
 */
export function displayModelName(make: string, model: string, vehicleClass?: string): string {
  let name = model.trim().replace(/\s+/g, ' ');
  if (!name) return name;
  const known = classKind(vehicleClass);
  const kind = known ?? guessKind(name);
  const carLike = kind === 'car' || kind === 'wagon';
  const isMini = /^mini$/i.test(make.trim());
  const hasBodyWord = BODY_WORD.test(name);

  let bodyAssigned = false;
  name = name.replace(DOOR_TOKEN, (_m, d: string) => {
    const doors = Number(d);
    if (carLike && !hasBodyWord && !bodyAssigned) {
      if (doors === 3 || doors === 5) {
        bodyAssigned = true;
        return 'Hatchback';
      }
      if (!isMini && doors === 4) {
        bodyAssigned = true;
        return 'Sedan';
      }
      if (!isMini && doors === 2) {
        bodyAssigned = true;
        return 'Coupe';
      }
    }
    return `${doors}-Door`;
  });

  // On cars, EPA's "4WD" is all-wheel drive and "2WD" says nothing the drive badge doesn't.
  if (bodyAssigned || (known !== undefined && carLike)) {
    name = name.replace(/\b4WD\b/g, 'AWD').replace(/\s*\b2WD\b/g, '');
  }

  name = mazdaPrefix(make, name);
  return name.replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').replace(/\s+-\s*$/, '').trim() || model.trim();
}

/**
 * Display names for one menu of models. Falls back to the raw name for any models whose cleaned names collide,
 * so two different listings never look identical. `classes` maps raw model -> EPA VClass when known.
 */
export function displayModelNames(make: string, models: string[], classes?: Record<string, string | undefined>): Map<string, string> {
  const out = new Map<string, string>();
  const byLabel = new Map<string, string[]>();
  for (const m of models) {
    const label = displayModelName(make, m, classes?.[m]);
    out.set(m, label);
    const key = label.toLowerCase();
    byLabel.set(key, [...(byLabel.get(key) ?? []), m]);
  }
  for (const group of byLabel.values()) {
    if (group.length > 1) for (const m of group) out.set(m, m);
  }
  return out;
}

/** "2025 Mazda3 Hatchback" (the make is not repeated when the model name already starts with it). */
export function vehicleDisplayName(year: number | undefined, make: string, displayModel: string): string {
  const m = make.trim();
  const base = m && displayModel.toLowerCase().startsWith(m.toLowerCase()) ? displayModel : `${m} ${displayModel}`.trim();
  return year ? `${year} ${base}` : base;
}

/** The EPA name says the car is a hatchback/liftback (EPA counts its cargo space as interior, inflating the size class). */
export function isHatchbackName(model: string, vehicleClass?: string): boolean {
  const kind = classKind(vehicleClass) ?? guessKind(model);
  if (kind !== 'car' && kind !== 'wagon') return false;
  if (/\b(hatchback|sportback|liftback)\b/i.test(model)) return true;
  return [...model.matchAll(DOOR_TOKEN)].some((m) => m[1] === '3' || m[1] === '5');
}

/** NHTSA body classes are verbose ("Sedan/Saloon", "Hatchback/Liftback/Notchback"); keep the everyday word. */
export function shortBodyClass(bodyClass?: string): string | undefined {
  const b = (bodyClass ?? '').trim();
  if (!b) return undefined;
  const l = b.toLowerCase();
  if (l.includes('crossover')) return 'Crossover';
  if (l.includes('sport utility')) return 'SUV';
  if (l.includes('minivan')) return 'Minivan';
  if (l.startsWith('hatchback')) return 'Hatchback';
  if (l.startsWith('sedan')) return 'Sedan';
  if (l.startsWith('convertible')) return 'Convertible';
  return b.split('/')[0].replace(/\s*\([^)]*\)\s*/g, ' ').trim() || b;
}
