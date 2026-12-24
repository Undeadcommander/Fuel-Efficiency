import { describe, expect, it } from 'vitest';
import { SAMPLE_DRIVE_CENTER, SAMPLE_SWEEPER_DRIVE, SAMPLE_TWISTY_DRIVE } from '../../../shared/fixtures/drives';
import { F150_2019, MX5_2020 } from '../../../shared/fixtures/vehicles';
import type { DriveConditionsResponse, SpiritedDrive, VehicleProfile } from '../../../shared/types';
import { carTraits } from '../carTraits';
import { roadMetrics } from '../fitModel';
import { adaptTips, conditionsAdverse } from './conditionTips';
import {
  bandOf,
  bestTimes,
  localDay,
  OVERRIDE_FLOOR,
  riskTimeline,
  scoreDriveRisk,
  WINDOW_SLACK,
  type RiskConditions,
  type RiskSubject,
} from './risk';
import { riskSegments } from './segments';
import { syntheticWeather, type HourSpec } from './testUtils';
import { tireAssumption } from './tires';
import { HOUR_MS, type WeatherAlert } from './weather';
import { DEFAULT_IMPORTANCE, effectiveWeights, PRESET_SAFETY_WEIGHTS } from './weights';

/** 11 AM PDT on a June Saturday: broad daylight. */
const DAY = Date.parse('2026-06-20T18:00:00Z');
/** Midnight PDT. */
const NIGHT = Date.parse('2026-06-21T07:00:00Z');
const WEIGHTS = PRESET_SAFETY_WEIGHTS.balanced;

function subject(drive: SpiritedDrive = SAMPLE_TWISTY_DRIVE, vehicle: VehicleProfile = MX5_2020, exhilaration = 50): RiskSubject {
  return { drive, metrics: roadMetrics(drive), car: carTraits(vehicle), tires: tireAssumption(vehicle), exhilaration, timeS: 3600 };
}

function traffic(drive: SpiritedDrive, now: number, extra: Partial<DriveConditionsResponse> = {}, busy = 0.1): DriveConditionsResponse {
  return {
    trafficSource: 'tomtom-live',
    fetchedAt: new Date(now).toISOString(),
    hourStart: new Date(Math.floor(now / HOUR_MS) * HOUR_MS).toISOString(),
    busyness: { [drive.id]: Array.from({ length: 49 }, () => busy) },
    traffic: [{ driveId: drive.id, closed: false, liveDelayS: 0, liveTravelTimeS: 3600, congestedShare: 0 }],
    incidents: [],
    warnings: [],
    ...extra,
  };
}

function conditions(now: number, spec?: (t: number) => HourSpec, opts: Partial<RiskConditions> = {}, drive: SpiritedDrive = SAMPLE_TWISTY_DRIVE): RiskConditions {
  return {
    weather: syntheticWeather(SAMPLE_DRIVE_CENTER, now - 48 * HOUR_MS, 100, spec),
    alerts: [],
    traffic: traffic(drive, now),
    now,
    ...opts,
  };
}

describe('scoreDriveRisk', () => {
  it('is low and good to go on a dry, mild day', () => {
    const r = scoreDriveRisk(subject(), conditions(DAY), WEIGHTS, DAY);
    expect(r.band).toBe('low');
    expect(r.verdict).toBe('go');
    expect(r.overrides).toEqual([]);
    expect(r.missing).toEqual([]);
    expect(r.categories.map((c) => c.weight)).toEqual([35, 25, 20, 20]);
    // The score is the weighted sum of the categories.
    expect(r.score).toBe(Math.round(r.categories.reduce((s, c) => s + c.points, 0)));
  });

  it('raises weather and road & car risk in the rain, and explains why', () => {
    const dry = scoreDriveRisk(subject(), conditions(DAY), WEIGHTS, DAY);
    const wet = scoreDriveRisk(subject(), conditions(DAY, (t) => (t >= DAY - HOUR_MS ? { precipMm: 3, condition: 'rain' } : {})), WEIGHTS, DAY);
    const cat = (r: typeof wet, c: string) => r.categories.find((x) => x.category === c)!;
    expect(cat(wet, 'weather').risk).toBeGreaterThan(50);
    expect(cat(wet, 'road').risk).toBeGreaterThan(cat(dry, 'road').risk + 20);
    expect(wet.score).toBeGreaterThan(dry.score);
    expect(cat(wet, 'weather').reasons[0]).toMatch(/Rain during the drive/);
    expect(cat(wet, 'road').reasons.join(' ')).toMatch(/Wet, tight corners/);
    expect(wet.flags.wet).toBeGreaterThan(0.5);
  });

  it('counts rain from earlier as lingering wet roads', () => {
    const r = scoreDriveRisk(subject(), conditions(DAY, (t) => (t >= DAY - 4 * HOUR_MS && t < DAY - 2 * HOUR_MS ? { precipMm: 4, condition: 'rain' } : {})), WEIGHTS, DAY);
    const w = r.categories.find((c) => c.category === 'weather')!;
    expect(w.reasons[0]).toMatch(/Rain earlier/);
    expect(r.flags.wet).toBeGreaterThan(0.15);
  });

  it('forces High risk for ice, whatever the weights', () => {
    const icy = conditions(DAY, (t) => (t >= DAY - 2 * HOUR_MS ? { tempC: -1, precipMm: 1, condition: 'rain' } : {}));
    const ignoreAll = effectiveWeights(WEIGHTS, { weather: 0, traffic: 0, light: 0, road: 0 });
    for (const w of [WEIGHTS, ignoreAll]) {
      const r = scoreDriveRisk(subject(), icy, w, DAY);
      expect(r.overrides.map((o) => o.key)).toContain('ice');
      expect(r.band).toBe('high');
      expect(r.score).toBeGreaterThanOrEqual(OVERRIDE_FLOOR);
      expect(r.verdict).toBe('not-advised');
    }
  });

  it('forces High risk for thunderstorms, dense fog and NWS driving warnings', () => {
    const storm = scoreDriveRisk(subject(), conditions(DAY, () => ({ condition: 'thunder' })), WEIGHTS, DAY);
    expect(storm.overrides.map((o) => o.key)).toContain('thunder');
    const fog = scoreDriveRisk(subject(), conditions(DAY, () => ({ visibilityM: 120 })), WEIGHTS, DAY);
    expect(fog.overrides.map((o) => o.key)).toContain('fog');
    const warning: WeatherAlert = { id: 'a', event: 'High Wind Warning', headline: '', severity: 'Severe', onset: DAY - HOUR_MS, ends: DAY + 3 * HOUR_MS, drivingWarning: true };
    const warned = scoreDriveRisk(subject(), conditions(DAY, undefined, { alerts: [warning] }), WEIGHTS, DAY);
    expect(warned.overrides.map((o) => o.key)).toContain('warning');
    // After the warning ends it no longer applies.
    const later = scoreDriveRisk(subject(), conditions(DAY, undefined, { alerts: [warning] }), WEIGHTS, DAY + 5 * HOUR_MS);
    expect(later.overrides).toEqual([]);
  });

  it('forces High risk for a closure on the drive now, but not for a start hours later', () => {
    const t = traffic(SAMPLE_TWISTY_DRIVE, DAY, { traffic: [{ driveId: SAMPLE_TWISTY_DRIVE.id, closed: true, worst: 'Road closed' }] });
    const now = scoreDriveRisk(subject(), conditions(DAY, undefined, { traffic: t }), WEIGHTS, DAY);
    expect(now.overrides.map((o) => o.key)).toEqual(['closure']);
    const later = scoreDriveRisk(subject(), conditions(DAY, undefined, { traffic: t }), WEIGHTS, DAY + 4 * HOUR_MS);
    expect(later.overrides).toEqual([]);
  });

  it('still forces High for reported hazards when the forecast is missing', () => {
    const warning: WeatherAlert = { id: 'a', event: 'Flash Flood Warning', headline: '', severity: 'Severe', onset: DAY - HOUR_MS, ends: DAY + 3 * HOUR_MS, drivingWarning: true };
    const r = scoreDriveRisk(subject(), conditions(DAY, undefined, { weather: undefined, alerts: [warning] }), WEIGHTS, DAY);
    expect(r.missing).toContain('weather');
    expect(r.overrides.map((o) => o.key)).toEqual(['warning']);
    expect(r.band).toBe('high');
    expect(r.verdict).toBe('not-advised');
    expect(r.categories.find((c) => c.category === 'weather')!.reasons.join(' ')).toMatch(/Flash Flood Warning/);
  });

  it('lets a live ice or flooding report fade instead of blocking the whole 48 h', () => {
    const flood = { id: 'f', category: 'flooding' as const, lat: 0, lng: 0, description: 'Flooding on CA-9', magnitude: 'major' as const, onDrives: [{ driveId: SAMPLE_TWISTY_DRIVE.id, distanceM: 4000 }] };
    const t = traffic(SAMPLE_TWISTY_DRIVE, DAY, { incidents: [flood] });
    const at = (h: number) => scoreDriveRisk(subject(), conditions(DAY, undefined, { traffic: t }), WEIGHTS, DAY + h * HOUR_MS);
    expect(at(0).overrides.map((o) => o.key)).toContain('flooding');
    expect(at(4).overrides).toEqual([]);
    expect(at(4).categories.find((c) => c.category === 'weather')!.reasons.join(' ')).toMatch(/may have drained/);
    expect(at(10).categories.find((c) => c.category === 'weather')!.reasons.join(' ')).not.toMatch(/Flooding/);
    // Without a forecast it still forces High now.
    const noWx = scoreDriveRisk(subject(), conditions(DAY, undefined, { traffic: t, weather: undefined }), WEIGHTS, DAY);
    expect(noWx.overrides.map((o) => o.key)).toContain('flooding');
  });

  it('ages live reports from when they were fetched, not from now', () => {
    // A closure fetched 3 h ago (the page stayed open) no longer forces High for leaving now.
    const t = traffic(SAMPLE_TWISTY_DRIVE, DAY - 3 * HOUR_MS, { traffic: [{ driveId: SAMPLE_TWISTY_DRIVE.id, closed: true, worst: 'Road closed' }] });
    const r = scoreDriveRisk(subject(), conditions(DAY, undefined, { traffic: t }), WEIGHTS, DAY);
    expect(r.overrides).toEqual([]);
    const fresh = traffic(SAMPLE_TWISTY_DRIVE, DAY, { traffic: [{ driveId: SAMPLE_TWISTY_DRIVE.id, closed: true, worst: 'Road closed' }] });
    expect(scoreDriveRisk(subject(), conditions(DAY, undefined, { traffic: fresh }), WEIGHTS, DAY).overrides.map((o) => o.key)).toEqual(['closure']);
  });

  it('counts incidents on the drive and busy hours as traffic risk', () => {
    const t = traffic(
      SAMPLE_TWISTY_DRIVE,
      DAY,
      {
        incidents: [
          { id: 'i1', category: 'accident', lat: 37.2, lng: -121.98, description: 'Accident on Summit Rd', magnitude: 'major', onDrives: [{ driveId: SAMPLE_TWISTY_DRIVE.id, distanceM: 5000 }] },
        ],
      },
      0.8,
    );
    const r = scoreDriveRisk(subject(), conditions(DAY, undefined, { traffic: t }), WEIGHTS, DAY);
    const tr = r.categories.find((c) => c.category === 'traffic')!;
    expect(tr.risk).toBeGreaterThan(60);
    expect(tr.reasons.join(' ')).toMatch(/Accident on Summit Rd/);
    expect(tr.reasons.join(' ')).toMatch(/Busy traffic/);
  });

  it('never reads missing weather as safe', () => {
    const r = scoreDriveRisk(subject(), conditions(DAY, undefined, { weather: undefined }), WEIGHTS, DAY);
    expect(r.missing).toContain('weather');
    expect(r.categories.find((c) => c.category === 'weather')!.available).toBe(false);
    expect(r.verdict).toBe('unknown');
    expect(r.categories.find((c) => c.category === 'weather')!.reasons[0]).toMatch(/Couldn't load/);
    const loading = scoreDriveRisk(subject(), conditions(DAY, undefined, { weather: undefined, weatherLoading: true }), WEIGHTS, DAY);
    expect(loading.categories.find((c) => c.category === 'weather')!.reasons[0]).toBe('Still loading the weather forecast.');
    const noTraffic = scoreDriveRisk(subject(), conditions(DAY, undefined, { traffic: undefined }), WEIGHTS, DAY);
    expect(noTraffic.missing).toContain('traffic');
    expect(noTraffic.verdict).toBe('unknown');
  });

  it('scores the dark much riskier than daylight on a tight road', () => {
    const day = scoreDriveRisk(subject(), conditions(DAY), WEIGHTS, DAY);
    const night = scoreDriveRisk(subject(), conditions(NIGHT), WEIGHTS, NIGHT);
    const light = (r: typeof day) => r.categories.find((c) => c.category === 'light')!.risk;
    expect(light(day)).toBe(0);
    expect(light(night)).toBeGreaterThan(60);
    expect(night.flags.dark).toBe(true);
  });

  it('warns about cold summer tires, and winter tires take that away', () => {
    const cold = conditions(DAY, () => ({ tempC: 3 }));
    const stock = scoreDriveRisk(subject(), cold, WEIGHTS, DAY);
    const winter = scoreDriveRisk(subject(SAMPLE_TWISTY_DRIVE, { ...MX5_2020, tuning: { tires: 'winter' } }), cold, WEIGHTS, DAY);
    const road = (r: typeof stock) => r.categories.find((c) => c.category === 'road')!;
    expect(road(stock).reasons[0]).toMatch(/Performance \(summer\) tires at 37°F/);
    expect(road(stock).reasons[0]).toMatch(/Tires matter more than anything else/);
    expect(road(stock).risk).toBeGreaterThan(road(winter).risk + 15);
    expect(stock.flags.coldTireLoss).toBeGreaterThan(0.5);
  });

  it('adds a little road risk for a spirited style', () => {
    const calm = scoreDriveRisk(subject(SAMPLE_TWISTY_DRIVE, MX5_2020, 0), conditions(DAY), WEIGHTS, DAY);
    const brisk = scoreDriveRisk(subject(SAMPLE_TWISTY_DRIVE, MX5_2020, 100), conditions(DAY), WEIGHTS, DAY);
    const road = (r: typeof calm) => r.categories.find((c) => c.category === 'road')!.risk;
    expect(road(brisk)).toBeGreaterThan(road(calm));
  });

  it('follows the weights: ignoring weather lowers a rainy score', () => {
    const rain = conditions(DAY, () => ({ precipMm: 3, condition: 'rain' }));
    const normal = scoreDriveRisk(subject(), rain, WEIGHTS, DAY);
    const noWeather = scoreDriveRisk(subject(), rain, effectiveWeights(WEIGHTS, { ...DEFAULT_IMPORTANCE, weather: 0 }), DAY);
    expect(noWeather.score).toBeLessThan(normal.score);
    expect(noWeather.categories.find((c) => c.category === 'weather')!.points).toBe(0);
  });

  it('bands scores', () => {
    expect([0, 24, 25, 49, 50, 74, 75, 100].map(bandOf)).toEqual(['low', 'low', 'moderate', 'moderate', 'elevated', 'elevated', 'high', 'high']);
  });
});

describe('riskTimeline and bestTimes', () => {
  it('starts with "leave now" and ends where the drive still fits in 48 h', () => {
    const now = DAY + 17 * 60_000;
    const tl = riskTimeline(subject(), conditions(now), WEIGHTS);
    expect(tl[0].startT).toBe(now);
    expect(tl[1].startT % HOUR_MS).toBe(0);
    expect(tl.at(-1)!.startT + 3600 * 1000).toBeLessThanOrEqual(now + 48 * HOUR_MS);
    expect(tl.length).toBeGreaterThan(40);
  });

  it('recommends the dry hours after a storm', () => {
    const now = DAY;
    const stormy = (t: number): HourSpec => (t < now + 3 * HOUR_MS ? { condition: 'thunder', precipMm: 6 } : {});
    const tl = riskTimeline(subject(), conditions(now, stormy), WEIGHTS);
    const best = bestTimes(tl, 'America/Los_Angeles')!;
    expect(best.now.verdict).toBe('not-advised');
    expect(best.today).toBeDefined();
    expect(best.today!.from).toBeGreaterThanOrEqual(now + 3 * HOUR_MS);
    expect(best.next48h).toBeDefined();
    expect(best.leastRisky).toBeUndefined();
  });

  it('keeps the safest windows tight: near the best score, and today\'s inside today', () => {
    const now = DAY;
    const tl = riskTimeline(subject(), conditions(now), WEIGHTS);
    const best = bestTimes(tl, 'America/Los_Angeles')!;
    for (const w of [best.today!, best.next48h!]) {
      const inWindow = tl.filter((r) => r.startT >= w.from && r.startT <= w.to);
      expect(inWindow.length).toBeGreaterThan(0);
      for (const r of inWindow) expect(r.score).toBeLessThanOrEqual(w.score + WINDOW_SLACK);
    }
    expect(localDay(best.today!.to, 'America/Los_Angeles')).toBe(localDay(now, 'America/Los_Angeles'));
  });

  it('never stretches a safest window into hours without a forecast', () => {
    const now = DAY;
    // The forecast ends 6 h from now: later hours have no weather.
    const cond = conditions(now);
    cond.weather = syntheticWeather(SAMPLE_DRIVE_CENTER, now - 48 * HOUR_MS, 54);
    const tl = riskTimeline(subject(), cond, WEIGHTS);
    expect(tl.some((r) => r.missing.includes('weather'))).toBe(true);
    const best = bestTimes(tl, 'America/Los_Angeles')!;
    for (const w of [best.today, best.next48h]) {
      if (!w) continue;
      for (const r of tl.filter((x) => x.startT >= w.from && x.startT <= w.to)) expect(r.missing).not.toContain('weather');
    }
  });

  it('falls back to the least risky time when nothing is acceptable', () => {
    const tl = riskTimeline(subject(), conditions(DAY, () => ({ condition: 'thunder' })), WEIGHTS);
    const best = bestTimes(tl, 'America/Los_Angeles')!;
    expect(best.today).toBeUndefined();
    expect(best.next48h).toBeUndefined();
    expect(best.leastRisky).toBeDefined();
  });

  it('names no time at all, not even a least risky one, without a forecast', () => {
    const tl = riskTimeline(subject(), { ...conditions(DAY), weather: undefined }, WEIGHTS);
    const best = bestTimes(tl, 'America/Los_Angeles')!;
    expect(best.next48h).toBeUndefined();
    expect(best.leastRisky).toBeUndefined();
  });
});

describe('riskSegments', () => {
  it('marks wet tight corners and descents on the map', () => {
    const rain = conditions(DAY, () => ({ precipMm: 3, condition: 'rain' }));
    const r = scoreDriveRisk(subject(), rain, WEIGHTS, DAY);
    const segs = riskSegments(SAMPLE_TWISTY_DRIVE, r, carTraits(MX5_2020), 3600, rain.weather, rain.traffic, DAY);
    expect(segs.map((s) => s.kind)).toEqual(expect.arrayContaining(['wet-corners', 'descent']));
    expect(segs.every((s) => s.endDistanceM > s.startDistanceM)).toBe(true);
  });

  it('marks long descents for heavy vehicles even when dry, and live incidents on the drive', () => {
    const t = traffic(SAMPLE_TWISTY_DRIVE, DAY, {
      incidents: [{ id: 'x', category: 'roadworks', lat: 0, lng: 0, description: 'Roadworks', magnitude: 'minor', onDrives: [{ driveId: SAMPLE_TWISTY_DRIVE.id, distanceM: 8000 }] }],
    });
    const cond = conditions(DAY, undefined, { traffic: t });
    const r = scoreDriveRisk(subject(SAMPLE_TWISTY_DRIVE, F150_2019), cond, WEIGHTS, DAY);
    const segs = riskSegments(SAMPLE_TWISTY_DRIVE, r, carTraits(F150_2019), 3600, cond.weather, t, DAY);
    expect(segs.find((s) => s.kind === 'descent')?.label).toMatch(/heavy vehicle/);
    expect(segs.find((s) => s.kind === 'incident')).toMatchObject({ startDistanceM: 7850, endDistanceM: 8150 });
    expect(segs.some((s) => s.kind === 'wet-corners')).toBe(false);
  });

  it('marks near-freezing high ground on a wet road', () => {
    // 3°C at the grid point (sea level), the drive climbs ~650 m: about -1°C up top.
    const cold = { ...conditions(DAY, () => ({ tempC: 3, precipMm: 1, condition: 'rain' })) };
    cold.weather = syntheticWeather(SAMPLE_DRIVE_CENTER, DAY - 48 * HOUR_MS, 100, () => ({ tempC: 3, precipMm: 1, condition: 'rain' }), 0);
    const r = scoreDriveRisk(subject(), cold, WEIGHTS, DAY);
    const segs = riskSegments(SAMPLE_TWISTY_DRIVE, r, carTraits(MX5_2020), 3600, cold.weather, cold.traffic, DAY);
    expect(segs.some((s) => s.kind === 'freezing' && s.severity === 'danger')).toBe(true);
  });
});

describe('conditions-aware tips', () => {
  const car = carTraits(MX5_2020);
  const tires = tireAssumption(MX5_2020);
  const base = [
    { id: 'drive-x-corners', category: 'fun' as const, title: 'Smooth in, smooth out', body: 'Brake before the bend. Build speed briskly out of each bend where the road ahead is clear, always within the posted limit.', impact: 'high' as const },
    { id: 'drive-x-momentum', category: 'fun' as const, title: 'Carry your momentum', body: 'Flow.', impact: 'high' as const },
  ];

  it('leaves the tips alone in good conditions', () => {
    const r = scoreDriveRisk(subject(), conditions(DAY), WEIGHTS, DAY);
    expect(conditionsAdverse(r)).toBe(false);
    expect(adaptTips(base, 'x', r, car, tires)).toBe(base);
  });

  it('leads with wet-road advice for this car and tones down the brisk tips', () => {
    const r = scoreDriveRisk(subject(), conditions(DAY, () => ({ precipMm: 3, condition: 'rain' })), WEIGHTS, DAY);
    const out = adaptTips(base, 'x', r, car, tires);
    expect(out[0].id).toBe('drive-x-cond-wet');
    expect(out[0].body).toMatch(/rear-drive MX-5/);
    expect(out.some((t) => t.id.endsWith('-momentum'))).toBe(false);
    const corners = out.find((t) => t.id === 'drive-x-corners')!;
    expect(corners.body).not.toMatch(/briskly/);
    expect(corners.body).toMatch(/keep the pace gentle/);
  });

  it('explains cold tires and points to the tire setting when they are a guess', () => {
    const r = scoreDriveRisk(subject(SAMPLE_SWEEPER_DRIVE), conditions(DAY, () => ({ tempC: 2 }), {}, SAMPLE_SWEEPER_DRIVE), WEIGHTS, DAY);
    const out = adaptTips(base, 'x', r, car, tires);
    const cold = out.find((t) => t.id === 'drive-x-cond-cold-tires')!;
    expect(cold.body).toMatch(/Tune for my car/);
  });
});
