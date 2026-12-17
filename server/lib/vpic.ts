/**
 * NHTSA vPIC VIN decoding + matching to fueleconomy.gov options. WORKSTREAM A.
 * https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/{vin}?format=json
 */
import type { VehicleOption, VinDecodeResult } from '../../src/shared/api';
import {
  DAY_MS,
  TtlCache,
  UpstreamError,
  fetchJson,
  getMakes,
  getModels,
  getOptions,
  isCatalogAnswer,
  markCatalogAnswer,
} from './fueleconomy';
import { keepAlive } from './keepAlive';

export const VPIC_BASE = 'https://vpic.nhtsa.dot.gov/api/vehicles';

/** 17 characters, digits and capital letters except I, O and Q. */
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

export function normalizeVin(input: string): string {
  return input.trim().toUpperCase().replace(/[\s-]/g, '');
}

/** Returns a plain-English problem with the VIN, or undefined when the format is valid. */
export function vinFormatProblem(vin: string): string | undefined {
  if (vin.length !== 17) return `A VIN has 17 characters; this one has ${vin.length}.`;
  if (/[IOQ]/.test(vin)) return 'VINs never contain the letters I, O or Q (they look like 1 and 0).';
  if (!VIN_RE.test(vin)) return 'A VIN only contains letters and digits.';
  return undefined;
}

const TRANSLIT: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

/** North-American check digit (position 9). Many non-US VINs legitimately fail it. */
export function vinCheckDigitValid(vin: string): boolean {
  if (!VIN_RE.test(vin)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const c = vin[i];
    const v = /\d/.test(c) ? Number(c) : TRANSLIT[c];
    sum += v * WEIGHTS[i];
  }
  const r = sum % 11;
  return vin[8] === (r === 10 ? 'X' : String(r));
}

// ---------------------------------------------------------------------------
// vPIC decode
// ---------------------------------------------------------------------------

export interface VpicDecoded {
  vin: string;
  errorCode: string;
  errorText: string;
  year?: number;
  make?: string;
  model?: string;
  trim?: string;
  series?: string;
  displacementL?: number;
  cylinders?: number;
  fuelType?: string;
  fuelTypeSecondary?: string;
  driveType?: string;
  horsepower?: number;
  bodyClass?: string;
  electrificationLevel?: string;
  transmissionStyle?: string;
  transmissionSpeeds?: number;
  turbo?: boolean;
}

const decodeCache = new TtlCache<VpicDecoded>(DAY_MS);

export function clearVpicCaches() {
  decodeCache.clear();
}

const text = (r: Record<string, unknown>, k: string): string | undefined => {
  const v = r[k];
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s && s !== 'Not Applicable' ? s : undefined;
};
const number = (r: Record<string, unknown>, k: string): number | undefined => {
  const s = text(r, k);
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

export function mapVpicResult(vin: string, body: unknown): VpicDecoded {
  const results = (body as { Results?: unknown } | null)?.Results;
  const r = Array.isArray(results) ? (results[0] as Record<string, unknown> | undefined) : undefined;
  if (!r) throw new UpstreamError('NHTSA vPIC sent an unexpected response', 502, 'UPSTREAM_FAILED');
  const displ = number(r, 'DisplacementL');
  const turboText = text(r, 'Turbo');
  return {
    vin,
    errorCode: text(r, 'ErrorCode') ?? '',
    errorText: text(r, 'ErrorText') ?? '',
    year: number(r, 'ModelYear'),
    make: text(r, 'Make'),
    model: text(r, 'Model'),
    trim: text(r, 'Trim'),
    series: text(r, 'Series'),
    displacementL: displ !== undefined ? Math.round(displ * 10) / 10 : undefined,
    cylinders: number(r, 'EngineCylinders'),
    fuelType: text(r, 'FuelTypePrimary'),
    fuelTypeSecondary: text(r, 'FuelTypeSecondary'),
    driveType: text(r, 'DriveType'),
    horsepower: number(r, 'EngineHP'),
    bodyClass: text(r, 'BodyClass'),
    electrificationLevel: text(r, 'ElectrificationLevel'),
    transmissionStyle: text(r, 'TransmissionStyle'),
    transmissionSpeeds: number(r, 'TransmissionSpeeds'),
    turbo: turboText ? /^y/i.test(turboText) : undefined,
  };
}

export function decodeVinRaw(vin: string): Promise<VpicDecoded> {
  const url = `${VPIC_BASE}/DecodeVinValues/${encodeURIComponent(vin)}?format=json`;
  return decodeCache.get(vin, async () => mapVpicResult(vin, await fetchJson(url, { service: 'NHTSA vPIC' })));
}

// ---------------------------------------------------------------------------
// Fuzzy matching to fueleconomy.gov
// ---------------------------------------------------------------------------

/** "F-150" -> "f150", "Mercedes-Benz" -> "mercedesbenz". */
export const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
export const tokens = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);

/** Find fueleconomy.gov's spelling of a vPIC make ("MERCEDES-BENZ" -> "Mercedes-Benz"). */
export function matchMake(vpicMake: string, epaMakes: string[]): string | undefined {
  const target = compact(vpicMake);
  if (!target) return undefined;
  return (
    epaMakes.find((m) => compact(m) === target) ??
    epaMakes.find((m) => compact(m).startsWith(target) || target.startsWith(compact(m)))
  );
}

type DriveClass = '4wd' | 'awd' | 'fwd' | 'rwd' | '2wd';

function vpicDrive(driveType?: string): DriveClass | undefined {
  if (!driveType) return undefined;
  const d = driveType.toLowerCase();
  if (/4wd|4x4|4-wheel/.test(d)) return '4wd';
  if (/awd|all-wheel/.test(d)) return 'awd';
  if (/fwd|front-wheel/.test(d)) return 'fwd';
  if (/rwd|rear-wheel/.test(d)) return 'rwd';
  if (/4x2|2wd|2-wheel/.test(d)) return '2wd';
  return undefined;
}

function modelDrive(model: string): DriveClass | undefined {
  const t = tokens(model);
  if (t.includes('4wd') || t.includes('4x4')) return '4wd';
  if (t.includes('awd')) return 'awd';
  if (t.includes('fwd')) return 'fwd';
  if (t.includes('rwd')) return 'rwd';
  if (t.includes('2wd')) return '2wd';
  return undefined;
}

function driveScore(want: DriveClass | undefined, have: DriveClass | undefined): number {
  if (!want || !have) return 0;
  if (want === have) return 12;
  const fourish = (d: DriveClass) => d === '4wd' || d === 'awd';
  const twoish = (d: DriveClass) => d === 'fwd' || d === 'rwd' || d === '2wd';
  if (fourish(want) && fourish(have)) return 6;
  if (twoish(want) && twoish(have)) return want === '2wd' || have === '2wd' ? 8 : -10;
  return -15;
}

type Electrification = 'none' | 'hybrid' | 'phev' | 'ev' | 'fcev';

function vpicElectrification(d: VpicDecoded): Electrification {
  const e = (d.electrificationLevel ?? '').toLowerCase();
  const fuel = (d.fuelType ?? '').toLowerCase();
  if (e.includes('phev') || e.includes('plug-in')) return 'phev';
  if (e.includes('bev') || fuel === 'electric') return 'ev';
  if (e.includes('fcev') || fuel.includes('hydrogen')) return 'fcev';
  // Mild hybrids (48 V) are listed as plain models on fueleconomy.gov.
  if (e.includes('hev') && !e.includes('mild')) return 'hybrid';
  return 'none';
}

function modelElectrification(model: string): Electrification {
  const m = model.toLowerCase();
  if (/plug-in|phev|\bprime\b|energi|e-hybrid|4xe|recharge|\bphv\b/.test(m)) return 'phev';
  if (/\bhybrid\b|\bhev\b/.test(m)) return 'hybrid';
  if (/\bev\b|electric|lightning|e-tron|\bbev\b/.test(m)) return 'ev';
  if (/\bfcv\b|fuel cell/.test(m)) return 'fcev';
  return 'none';
}

/**
 * Score how well a fueleconomy.gov model name matches the decoded vehicle (higher is better, < 20 = no match).
 * vPIC sometimes repeats the make in the model ("Mazda3", make MAZDA) where the EPA drops it ("3 4-Door 2WD"),
 * so the model is also scored with that leading make removed and the better score wins.
 */
export function scoreModel(decoded: VpicDecoded, epaModel: string): number {
  const full = scoreModelAs(decoded, decoded.model ?? '', epaModel);
  const stripped = stripMakePrefix(decoded.make, decoded.model);
  if (stripped) return Math.max(full, scoreModelAs(decoded, stripped, epaModel));
  return full;
}

/** "Mazda3" + make "MAZDA" -> "3"; undefined when the model doesn't start with the make or nothing would be left. */
function stripMakePrefix(make: string | undefined, model: string | undefined): string | undefined {
  const want = compact(make ?? '');
  if (want.length < 2 || !model) return undefined;
  let seen = '';
  for (let i = 0; i < model.length; i++) {
    seen += compact(model[i]);
    if (seen.length > want.length || !want.startsWith(seen)) return undefined;
    if (seen === want) {
      const rest = model.slice(i + 1).replace(/^[\s\-:]+/, '');
      return compact(rest) ? rest : undefined;
    }
  }
  return undefined;
}

function scoreModelAs(decoded: VpicDecoded, vModel: string, epaModel: string): number {
  const v = compact(vModel);
  const e = compact(epaModel);
  if (!v || !e) return 0;

  let score = 0;
  if (e === v) score = 100;
  else if (e.startsWith(v)) score = 70 - Math.min(20, (e.length - v.length) / 2);
  else if (v.startsWith(e)) score = 55;
  else {
    const vt = tokens(vModel);
    const et = tokens(epaModel);
    // The first word is the nameplate ("Silverado 1500" vs "Silverado 4WD"); without it, no match
    // (otherwise "MX-5" would match "CX-5" on the shared "5").
    if (!vt[0] || !et[0] || !(compact(et[0]) === vt[0] || (vt[0].length >= 3 && compact(et[0]).startsWith(vt[0])))) return 0;
    const shared = vt.filter((t) => et.some((x) => compact(x) === t || (t.length >= 3 && compact(x).startsWith(t))));
    score = 35 + 20 * (shared.length / vt.length);
  }

  // Trim / series words appearing in the EPA name ("Camry LE/SE" for trim "LE").
  const extras = tokens(`${decoded.trim ?? ''} ${decoded.series ?? ''}`).filter((t) => t.length >= 2);
  const et = tokens(epaModel);
  for (const t of extras) if (et.includes(t)) score += 4;

  score += driveScore(vpicDrive(decoded.driveType), modelDrive(epaModel));

  // Flex-fuel listings only when the VIN says the car takes E85.
  const flexVin = /ethanol|e85/i.test(decoded.fuelTypeSecondary ?? '');
  if (/\bffv\b/i.test(epaModel)) score += flexVin ? 10 : -12;
  else if (flexVin) score -= 4;

  const want = vpicElectrification(decoded);
  const have = modelElectrification(epaModel);
  if (want === have) score += want === 'none' ? 0 : 15;
  else if (want === 'none' || have === 'none') score -= 25;
  else score -= 10;

  // Body hints: "Civic 4Dr" vs "Civic 5Dr", "Wagon", "Convertible".
  const body = (decoded.bodyClass ?? '').toLowerCase();
  if (body) {
    // EPA writes "5Dr", "5-Door", "5 Door" or "Hatchback"; NHTSA says "Hatchback/Liftback/Notchback".
    if (/hatchback/.test(body) && /\b[35]\s*-?\s*(door|dr)\b|hatchback/i.test(epaModel)) score += 5;
    if (/sedan/.test(body) && /\b4\s*-?\s*(door|dr)\b|sedan/i.test(epaModel)) score += 5;
    if (/convertible|cabrio/.test(body) && /convertible|cabrio|roadster|spyder|spider/.test(epaModel.toLowerCase())) score += 5;
    if (/wagon/.test(body) && /wagon/.test(epaModel.toLowerCase())) score += 5;
  }
  return score;
}

/** Score one fueleconomy.gov option ("Auto (S10), 6 cyl, 3.5 L, Turbo") against the decoded engine. */
export function scoreOption(decoded: VpicDecoded, label: string): number {
  let score = 0;
  const l = label.toLowerCase();
  const displ = /(\d+(?:\.\d+)?)\s*l\b/.exec(l);
  const cyl = /(\d+)\s*cyl/.exec(l);
  if (decoded.displacementL !== undefined && displ) {
    const diff = Math.abs(Number(displ[1]) - decoded.displacementL);
    score += diff <= 0.05 ? 20 : diff <= 0.15 ? 12 : diff <= 0.35 ? 0 : -15;
  }
  if (decoded.cylinders !== undefined && cyl) score += Number(cyl[1]) === decoded.cylinders ? 8 : -8;
  const fuel = (decoded.fuelType ?? '').toLowerCase();
  if (fuel.includes('diesel')) score += l.includes('diesel') ? 12 : -12;
  else if (fuel && l.includes('diesel')) score -= 12;
  if (decoded.turbo === true) score += l.includes('turbo') ? 5 : -3;
  if (decoded.transmissionStyle) {
    // vPIC styles: "Manual/Standard", "Automatic", "Continuously Variable Transmission (CVT)",
    // "Dual-Clutch Transmission (DCT)", "Automated Manual Transmission (AMT)". EPA lists AMT/DCT as "Auto (AM...)".
    const style = decoded.transmissionStyle;
    if (/automat|cvt|continuously|dual/i.test(style)) score += l.startsWith('auto') ? 3 : -4;
    else if (/manual|standard/i.test(style)) score += l.startsWith('man') ? 6 : -4;
  }
  if (decoded.transmissionSpeeds && decoded.transmissionSpeeds > 1) {
    const speeds = /(?:\(?(?:s|a|am|am-s|av-s)?(\d+)\)|(\d+)-spd)/.exec(l);
    const n = speeds ? Number(speeds[1] ?? speeds[2]) : undefined;
    if (n !== undefined) score += n === decoded.transmissionSpeeds ? 4 : -2;
  }
  return score;
}

export interface MatchedOptions {
  epaMake?: string;
  options: VehicleOption[];
  /** Some menu came from the static catalog snapshot (fueleconomy.gov down): the result must not be cached long. */
  fromCatalog?: boolean;
}

/** Find the fueleconomy.gov options that best fit a decoded VIN. */
export async function matchEpaOptions(decoded: VpicDecoded, maxModels = 4, maxOptions = 12): Promise<MatchedOptions> {
  if (!decoded.year || !decoded.make || !decoded.model) return { options: [] };
  const year = decoded.year;

  // The make, its models and the versions of the exact decoded model are normally three serial fueleconomy.gov round
  // trips. All three can be guessed from the VIN, so start them together; a wrong guess is just an unused (and
  // uncached, because empty) request. Failures of the guesses are ignored unless the guess turns out to be right.
  const guessMake = titleCase(decoded.make);
  const guessedModels = getModels(year, guessMake);
  const guessedOptions = getOptions(year, guessMake, decoded.model);
  // Guesses may outlive this request (shared via the menu cache): keep them alive on Workers (waitUntil).
  keepAlive(guessedModels);
  keepAlive(guessedOptions);

  const makes = await getMakes(year);
  let fromCatalog = isCatalogAnswer(makes);
  const epaMake = matchMake(decoded.make, makes);
  if (!epaMake) return { options: [], fromCatalog };
  const models = await (epaMake === guessMake ? guessedModels : getModels(year, epaMake));
  fromCatalog ||= isCatalogAnswer(models);
  const ranked = models
    .map((m) => ({ model: m, score: scoreModel(decoded, m) }))
    .filter((m) => m.score >= 20)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxModels);
  if (ranked.length === 0) return { epaMake, options: [], fromCatalog };

  const perModel = await Promise.all(
    ranked.map(async ({ model, score }) => {
      try {
        const opts = await (epaMake === guessMake && model === decoded.model ? guessedOptions : getOptions(year, epaMake, model));
        fromCatalog ||= isCatalogAnswer(opts);
        return opts.map((o) => ({ ...o, model, score: score + scoreOption(decoded, o.label) }));
      } catch {
        return [];
      }
    }),
  );
  const seen = new Set<number>();
  const options = perModel
    .flat()
    .sort((a, b) => b.score - a.score)
    .filter((o) => (seen.has(o.id) ? false : (seen.add(o.id), true)))
    .slice(0, maxOptions)
    .map((o) => ({ id: o.id, label: o.label, model: o.model }));
  return { epaMake, options, fromCatalog };
}

const titleCase = (s: string) =>
  s.length <= 3 && s === s.toUpperCase() ? s : s.toLowerCase().replace(/(^|[\s-])([a-z])/g, (_m, p: string, c: string) => p + c.toUpperCase());

/** Full flow: decode, then match. Throws UpstreamError(404) when vPIC can't identify the car. */
export async function decodeVin(vin: string): Promise<VinDecodeResult> {
  const decoded = await decodeVinRaw(vin);
  if (!decoded.year || !decoded.make) {
    throw new UpstreamError(
      'NHTSA could not identify a vehicle from this VIN. Check it for typos, or find your car by model instead.',
      404,
      'VIN_NOT_DECODED',
    );
  }

  const warnings: string[] = [];
  if (!vinCheckDigitValid(vin)) {
    warnings.push(
      'The VIN check digit does not add up. That is normal for some imports, but check for a typo if the car looks wrong.',
    );
  }

  let matched: MatchedOptions = { options: [] };
  let epaFailed = false;
  try {
    matched = await matchEpaOptions(decoded);
  } catch (err) {
    // vPIC worked; fueleconomy.gov failed. Return the decode so the user can still enter the car manually.
    epaFailed = true;
    warnings.push(
      err instanceof UpstreamError && err.code === 'UPSTREAM_MAINTENANCE'
        ? 'fueleconomy.gov is down for maintenance right now, so we could not look up EPA ratings for this VIN.'
        : err instanceof UpstreamError && (err.status === 502 || err.status === 503)
        ? 'fueleconomy.gov is not responding right now, so we could not look up EPA ratings for this VIN.'
        : 'We could not look up EPA ratings for this VIN.',
    );
  }
  if (matched.options.length === 0 && !epaFailed) {
    warnings.push('No matching fueleconomy.gov listing. You can enter the car manually with the details below.');
  }

  const result: VinDecodeResult = {
    vin,
    year: decoded.year,
    make: matched.epaMake ?? titleCase(decoded.make),
    model: decoded.model,
    trim: decoded.trim,
    options: matched.options,
    displacementL: decoded.displacementL,
    cylinders: decoded.cylinders,
    fuelType: decoded.fuelType,
    driveType: decoded.driveType,
    horsepower: decoded.horsepower,
    bodyClass: decoded.bodyClass,
    electrificationLevel: decoded.electrificationLevel,
    transmissionStyle: decoded.transmissionStyle,
    transmissionSpeeds: decoded.transmissionSpeeds,
    turbo: decoded.turbo,
    warnings: warnings.length ? warnings : undefined,
  };
  return matched.fromCatalog ? markCatalogAnswer(result) : result;
}
