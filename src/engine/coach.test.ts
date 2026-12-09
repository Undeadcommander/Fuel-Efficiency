import { describe, expect, it } from 'vitest';
import { mapEpaRecord } from '../../server/lib/fueleconomy';
import { FIXTURE_VEHICLES } from '../shared/fixtures/vehicles';
import { DEFAULT_STYLE, EFFICIENCY_LEVELS, withExhilaration } from '../shared/style';
import type { CoachCategory, CoachReport, CoachTip, VehicleProfile } from '../shared/types';
import { COACH_DEFAULT_PRICES, buildCoachReport, compareLevels, estimateStyle } from './coach';
import rawSamples from './vehicleData/fixtures/epa-raw-samples.json';
import { buildManualProfile, buildVehicleProfile } from './vehicleProfile';

const EXHILARATIONS = [0, 25, 50, 75, 100] as const;

const VALID_CATEGORIES: readonly CoachCategory[] = [
  'acceleration',
  'cruising',
  'coasting',
  'braking',
  'shifting',
  'hills',
  'traffic',
  'hybrid',
  'ev',
  'climate',
  'maintenance',
  'fun',
];
const VALID_IMPACTS: readonly CoachTip['impact'][] = ['high', 'medium', 'low'];

const epaSamples = rawSamples.map((s) => ({
  category: s.category,
  profile: buildVehicleProfile(mapEpaRecord(s.raw as Record<string, unknown>)),
}));
const epaByCategory = new Map(epaSamples.map((s) => [s.category, s.profile]));

const allProfiles: Array<{ name: string; profile: VehicleProfile; isEpa: boolean; category?: string }> = [
  ...epaSamples.map((s) => ({ name: `epa:${s.category}`, profile: s.profile, isEpa: true, category: s.category })),
  ...FIXTURE_VEHICLES.map((p) => ({ name: `fixture:${p.id}`, profile: p, isEpa: false })),
];

function collectReportTexts(report: CoachReport): string[] {
  return [
    report.headline,
    report.overview,
    report.accelerationGuide,
    report.tradeoff,
    ...report.tips.flatMap((t) => [t.title, t.body]),
  ];
}

function checkReportStringsSafety(report: CoachReport) {
  for (const text of collectReportTexts(report)) {
    // Exclude the benign pickup noun "tailgate" ("keep the tailgate up") here;
    // the exact prompt regex /\b(...|tailgat\w*|...)\b/i is also checked in its own test below.
    expect(text).not.toMatch(/\b(race|racing|drift|burnout|tailgat(?:ing|ed|es|er)|drafting)\b/i);
    expect(text).not.toMatch(/mph over/i);
    const limitMatches = text.matchAll(/(above|over|exceed\w*|past|passing) the (posted )?(speed )?limit/gi);
    for (const match of limitMatches) {
      const idx = match.index ?? 0;
      const prefix = text.slice(Math.max(0, idx - 25), idx);
      expect(prefix).toMatch(/\b(never|without|not)\b/i);
    }
  }
}

describe('buildCoachReport structure, safety, and monotonicity', () => {
  it.each(allProfiles)('generates valid, safe reports across all 5 levels for $name', ({ profile, isEpa }) => {
    const reports = EXHILARATIONS.map((x) => buildCoachReport(profile, withExhilaration(DEFAULT_STYLE, x)));

    for (let i = 0; i < EXHILARATIONS.length; i++) {
      const x = EXHILARATIONS[i];
      const report = reports[i];
      const level = EFFICIENCY_LEVELS[i];

      expect(report.vehicleId).toBe(profile.id);
      expect(report.headline.trim().length).toBeGreaterThan(0);
      expect(report.headline).toContain(level.name);
      expect(report.overview.trim().length).toBeGreaterThan(0);
      expect(report.accelerationGuide.trim().length).toBeGreaterThan(0);
      expect(report.tradeoff.trim().length).toBeGreaterThan(0);

      expect(report.targetCruiseMph.min).toBeLessThan(report.targetCruiseMph.max);
      expect(report.targetCruiseMph.max).toBeLessThanOrEqual(70);

      for (const mpg of [report.expectedMpg.city, report.expectedMpg.highway, report.expectedMpg.combined]) {
        expect(Number.isFinite(mpg)).toBe(true);
        expect(mpg).toBeGreaterThan(0);
      }

      expect(report.tips.length).toBeGreaterThanOrEqual(8);
      expect(report.tips.length).toBeLessThanOrEqual(14);
      const ids = new Set<string>();
      for (const tip of report.tips) {
        expect(ids.has(tip.id)).toBe(false);
        ids.add(tip.id);
        expect(VALID_CATEGORIES).toContain(tip.category);
        expect(VALID_IMPACTS).toContain(tip.impact);
        if (tip.estSavingsPct !== undefined) {
          expect(tip.estSavingsPct).toBeGreaterThanOrEqual(0);
        }
      }

      if (x === 100) {
        const bannedAt100 = ['accel-moderate', 'shift-manual-early', 'coast-pulse-glide', 'cruise-control', 'accel-hybrid-ev'];
        for (const id of bannedAt100) {
          expect(ids.has(id)).toBe(false);
        }
      }
      if (x === 0) {
        for (const id of ids) {
          expect(id.startsWith('fun-')).toBe(false);
          expect(id).not.toBe('shift-sport-mode');
        }
      }
      if (profile.powertrain === 'electric') {
        for (const id of ids) {
          expect(id.startsWith('shift-')).toBe(false);
        }
      }

      checkReportStringsSafety(report);
    }

    // Every level cruises at the posted limit (2026-12-03), so neighbouring levels can sit within rounding of each
    // other (e.g. a PHEV's blended engine use): allow 1 MPG, but the trend must still fall.
    for (let i = 1; i < reports.length; i++) {
      expect(reports[i].expectedMpg.combined).toBeLessThanOrEqual(reports[i - 1].expectedMpg.combined + 1);
    }
    expect(reports[reports.length - 1].expectedMpg.combined).toBeLessThan(reports[0].expectedMpg.combined);

    if (isEpa) {
      expect(reports[0].expectedMpg.combined).toBeGreaterThanOrEqual(profile.ratedCombinedMpg);
    }
    expect(reports[4].expectedMpg.combined).toBeLessThanOrEqual(reports[0].expectedMpg.combined * 0.95);
  });

  it('includes vehicle- and style-specific tips for sports manual, PHEV, and hybrid samples', () => {
    const sportsManual = epaByCategory.get('sports-manual-na')!;
    const sports0 = buildCoachReport(sportsManual, withExhilaration(DEFAULT_STYLE, 0));
    const sports100 = buildCoachReport(sportsManual, withExhilaration(DEFAULT_STYLE, 100));
    expect(sports0.tips.some((t) => t.id === 'shift-manual-early')).toBe(true);
    expect(sports100.tips.some((t) => t.id === 'fun-rev-match')).toBe(true);

    const phevCar = epaByCategory.get('phev-car')!;
    for (const x of EXHILARATIONS) {
      const rep = buildCoachReport(phevCar, withExhilaration(DEFAULT_STYLE, x));
      expect(rep.tips.some((t) => t.id === 'phev-plug-in')).toBe(true);
    }

    const hybridCar = epaByCategory.get('hybrid-car')!;
    const hybrid0 = buildCoachReport(hybridCar, withExhilaration(DEFAULT_STYLE, 0));
    expect(hybrid0.tips.some((t) => t.id === 'accel-hybrid-ev')).toBe(true);
  });

  // "Tailgate" alone is a pickup's bed gate (the aero tip says to keep it up); tailgating is the unsafe habit.
  it('never suggests racing, drifting, burnouts, tailgating or drafting', () => {
    for (const { profile } of allProfiles) {
      for (const x of EXHILARATIONS) {
        const report = buildCoachReport(profile, withExhilaration(DEFAULT_STYLE, x));
        for (const text of collectReportTexts(report)) {
          expect(text).not.toMatch(/\b(race|racing|drift\w*|burnouts?|tailgat(ing|er|ers)|draft(ing)?)\b/i);
        }
      }
    }
  });
});

describe('compareLevels and estimateStyle', () => {
  it.each(allProfiles)('returns ordered monotonic rows for $name', ({ profile }) => {
    const rows = compareLevels(profile);
    expect(rows).toHaveLength(EFFICIENCY_LEVELS.length);
    expect(rows.map((r) => r.levelId)).toEqual(EFFICIENCY_LEVELS.map((l) => l.id));
    expect(rows[0].vsHypermile).toEqual({ mpgPct: 0, costPer100Mi: 0, zeroTo45S: 0 });

    expect(rows[rows.length - 1].costPer100Mi).toBeGreaterThan(rows[0].costPer100Mi);
    for (let i = 0; i < rows.length; i++) {
      expect(rows[i].costPer100Mi).toBeGreaterThan(0);
      if (i > 0) {
        // Same cruise speed at every level: neighbours may differ only by small noise (≤ 3 % / 1 MPG). Only the
        // PHEV minivan shows it (~2 %, blended engine/battery use at Balanced); every other sample stays ordered.
        expect(rows[i].costPer100Mi).toBeGreaterThanOrEqual(rows[i - 1].costPer100Mi * 0.97);
        expect(rows[i].zeroTo45S).toBeLessThanOrEqual(rows[i - 1].zeroTo45S + 0.05);
        expect(rows[i].expectedMpg.combined).toBeLessThanOrEqual(rows[i - 1].expectedMpg.combined + 1);
      }
    }
  });

  it('scales costPer100Mi linearly with gas price for gas cars and leaves EVs unchanged', () => {
    const gas = epaByCategory.get('gas-midsize-8at')!;
    const ev = epaByCategory.get('ev-sedan')!;
    const doubleGasPrices = { ...COACH_DEFAULT_PRICES, gasUsdPerGal: COACH_DEFAULT_PRICES.gasUsdPerGal * 2 };

    const gasBase = compareLevels(gas, COACH_DEFAULT_PRICES);
    const gasDouble = compareLevels(gas, doubleGasPrices);
    for (let i = 0; i < gasBase.length; i++) {
      const ratio = gasDouble[i].costPer100Mi / gasBase[i].costPer100Mi;
      expect(ratio).toBeGreaterThan(1.99);
      expect(ratio).toBeLessThan(2.01);
    }

    const evBase = compareLevels(ev, COACH_DEFAULT_PRICES);
    const evDoubleGas = compareLevels(ev, doubleGasPrices);
    for (let i = 0; i < evBase.length; i++) {
      expect(evDoubleGas[i].costPer100Mi).toBe(evBase[i].costPer100Mi);
    }
  });

  it('estimateStyle is deterministic and finite for x = 0..100 step 5', () => {
    const gas = epaByCategory.get('gas-compact-cvt')!;
    for (let x = 0; x <= 100; x += 5) {
      const a = estimateStyle(gas, x);
      const b = estimateStyle(gas, x);
      expect(a).toEqual(b);
      expect(Number.isFinite(a.expectedMpg.combined)).toBe(true);
      expect(Number.isFinite(a.costPer100Mi)).toBe(true);
      expect(Number.isFinite(a.zeroTo45S)).toBe(true);
    }
  });
});

describe('coach copy by powertrain', () => {
  const reportsFor = (p: VehicleProfile) => EXHILARATIONS.map((x) => buildCoachReport(p, withExhilaration(DEFAULT_STYLE, x)));
  const tipIds = (p: VehicleProfile) => new Set(reportsFor(p).flatMap((r) => r.tips.map((t) => t.id)));

  it('keeps plug-in advice off hydrogen cars but on for EVs', () => {
    const fcv = epaByCategory.get('hydrogen')!;
    expect(fcv.powertrain).toBe('hydrogen');
    const ids = tipIds(fcv);
    expect(ids.has('ev-precondition')).toBe(false);
    expect(ids.has('ev-seat-heat')).toBe(false);
    const ev = epaByCategory.get('ev-sedan')!;
    expect(tipIds(ev).has('ev-precondition')).toBe(true);
  });

  it('does not call a hydrogen car "an EV" in its tips or acceleration guide', () => {
    for (const r of reportsFor(epaByCategory.get('hydrogen')!)) {
      for (const text of [r.accelerationGuide, ...r.tips.map((t) => t.body)]) expect(text).not.toMatch(/\ban EV\b/);
    }
  });

  it('describes CNG idle burn in GGE per hour, not gallons', () => {
    const cng = buildManualProfile({
      year: 2015,
      make: 'Honda',
      model: 'Civic Natural Gas',
      powertrain: 'cng',
      transmission: 'automatic',
      drivetrain: 'fwd',
      vehicleClass: 'compact',
      combinedMpg: 31,
    });
    expect(cng.assumptions.join(' ')).toMatch(/GGE\/h/);
    expect(cng.assumptions.join(' ')).not.toMatch(/gal\/h/);
    const idleTips = reportsFor(cng).flatMap((r) => r.tips.filter((t) => t.id === 'traffic-idle'));
    expect(idleTips.length).toBeGreaterThan(0);
    for (const t of idleTips) {
      expect(t.body).toMatch(/GGE\/h/);
      expect(t.body).not.toMatch(/gal\/h/);
    }
  });

  it('keeps engine and idling talk out of the Spirited overview for EVs and fuel-cell cars', () => {
    for (const cat of ['ev-sedan', 'hydrogen']) {
      const r = buildCoachReport(epaByCategory.get(cat)!, withExhilaration(DEFAULT_STYLE, 75));
      expect(r.overview).not.toMatch(/engine|idling/i);
    }
  });

  it('never tells Hypermiler drivers to cruise below the limit or below the flow of traffic', () => {
    for (const { profile } of epaSamples) {
      const r = buildCoachReport(profile, withExhilaration(DEFAULT_STYLE, 0));
      expect(r.overview).not.toMatch(/low end of the flow|lower highway speeds/i);
      expect(r.tradeoff).not.toMatch(/lower highway speeds/i);
    }
  });
});

describe('coach performance', () => {
  it('builds reports for all 26 samples x 5 levels in under 3 seconds', () => {
    const start = performance.now();
    for (const { profile } of epaSamples) {
      for (const x of EXHILARATIONS) {
        buildCoachReport(profile, withExhilaration(DEFAULT_STYLE, x));
      }
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(3000);
  });
});
