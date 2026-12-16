/** Unit conversions & US-unit formatting. PARENT-OWNED. Internal math is SI. */

export const MS_PER_MPH = 0.44704;
export const M_PER_MILE = 1609.344;
export const M_PER_FOOT = 0.3048;
export const L_PER_GALLON = 3.785411784;
/** EPA: 33.705 kWh of electricity = 1 gallon of gasoline equivalent. */
export const KWH_PER_GGE = 33.705;
/** Tailpipe CO2 (EPA). */
export const CO2_KG_PER_GAL_GASOLINE = 8.887;
export const CO2_KG_PER_GAL_DIESEL = 10.18;
/** Approx. US grid average, kg CO2 per kWh delivered. */
export const CO2_KG_PER_KWH_GRID = 0.37;

export const mphToMs = (mph: number) => mph * MS_PER_MPH;
export const msToMph = (ms: number) => ms / MS_PER_MPH;
export const kmhToMs = (kmh: number) => kmh / 3.6;
export const msToKmh = (ms: number) => ms * 3.6;
export const metersToMiles = (m: number) => m / M_PER_MILE;
export const milesToMeters = (mi: number) => mi * M_PER_MILE;
export const metersToFeet = (m: number) => m / M_PER_FOOT;
export const litersToGallons = (l: number) => l / L_PER_GALLON;
export const gallonsToLiters = (g: number) => g * L_PER_GALLON;

/** MPG <-> L/100km (same formula both ways). */
export const mpgToLPer100km = (mpg: number) => 235.214583 / mpg;
export const lPer100kmToMpg = (l100: number) => 235.214583 / l100;

/** MPG achieved over a distance. Returns 0 when nothing was consumed. */
export function mpgFrom(distanceM: number, liters: number): number {
  return liters > 0 ? metersToMiles(distanceM) / litersToGallons(liters) : 0;
}

/** MPGe achieved over a distance for electricity use. */
export function mpgeFrom(distanceM: number, kWh: number): number {
  return kWh > 0 ? metersToMiles(distanceM) / (kWh / KWH_PER_GGE) : 0;
}

export function formatMiles(m: number): string {
  const mi = metersToMiles(m);
  if (mi < 0.1) return `${Math.round(metersToFeet(m) / 10) * 10} ft`;
  return `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
}

export const formatMph = (ms: number) => `${Math.round(msToMph(ms))} mph`;

export function formatDuration(s: number): string {
  const totalMin = Math.round(s / 60);
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export const formatGallons = (liters: number) => `${litersToGallons(liters).toFixed(2)} gal`;
export const formatKwh = (kWh: number) => `${kWh.toFixed(1)} kWh`;
// One formatter, built once: toLocaleString with options builds a new Intl.NumberFormat on every call, and cost text is
// formatted for every drive on every preference change.
const USD_FORMAT = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });
export const formatUsd = (usd: number) => USD_FORMAT.format(usd);
export const formatMpg = (mpg: number, electric = false) => `${Math.round(mpg)} ${electric ? 'MPGe' : 'MPG'}`;

// Weather (added by parent: drive safety scoring)
export const cToF = (c: number) => (c * 9) / 5 + 32;
export const formatTempF = (c: number) => `${Math.round(cToF(c))}°F`;
export const mmToInches = (mm: number) => mm / 25.4;
/** Rain amount in inches: "0.3 in", "<0.1 in" for traces. */
export const formatRainIn = (mm: number) => (mmToInches(mm) < 0.05 ? '<0.1 in' : `${mmToInches(mm).toFixed(1)} in`);
/** Snow depth in inches (snowfall in cm): "2 in", "<1 in". */
export const formatSnowIn = (cm: number) => (cm / 2.54 < 1 ? '<1 in' : `${Math.round(cm / 2.54)} in`);
export const kmhToMph = (kmh: number) => kmh / 1.609344;
