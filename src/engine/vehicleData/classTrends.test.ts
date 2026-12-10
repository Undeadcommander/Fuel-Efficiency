import { describe, expect, it } from 'vitest';
import {
  FIRST_YEAR,
  MAX_DEVIATION,
  MIN_ENGINE_RECORDS,
  MIN_EV_RECORDS,
  type RefitRecord,
  median,
  refitClassTrends,
  renderClassTrendsModule,
  withinBounds,
} from '../../../scripts/lib/classRefit';
import { CLASS_PHYSICS } from './classTables';
import { CLASS_TREND_FIRST_YEAR, CLASS_TREND_MAX_DEVIATION, classTrend, refDisplacementFor } from './classTrends';
import type { ClassBucket } from './epaParsing';

const BUCKETS = Object.keys(CLASS_PHYSICS) as ClassBucket[];

describe('generated class trends', () => {
  it('agrees with the generator on the table start and the sanity bound', () => {
    expect(CLASS_TREND_FIRST_YEAR).toBe(FIRST_YEAR);
    expect(CLASS_TREND_MAX_DEVIATION).toBe(MAX_DEVIATION);
  });

  it('keeps every bucket and year within the bounds around the hand value', () => {
    for (const bucket of BUCKETS) {
      const hand = CLASS_PHYSICS[bucket].refDisplacementL;
      for (let year = FIRST_YEAR - 5; year <= 2035; year++) {
        const v = refDisplacementFor(bucket, year);
        expect(v, `${bucket} ${year}`).toBeGreaterThanOrEqual(hand * (1 - MAX_DEVIATION) - 1e-9);
        expect(v, `${bucket} ${year}`).toBeLessThanOrEqual(hand * (1 + MAX_DEVIATION) + 1e-9);
      }
    }
  });

  it('has a row for every bucket through at least the settled years', () => {
    for (const bucket of BUCKETS) expect(classTrend(bucket, 2020), bucket).toBeDefined();
  });

  it('uses the hand value before the table starts and for years it cannot read', () => {
    for (const bucket of BUCKETS) {
      expect(refDisplacementFor(bucket, FIRST_YEAR - 1)).toBe(CLASS_PHYSICS[bucket].refDisplacementL);
      expect(refDisplacementFor(bucket, 1950)).toBe(CLASS_PHYSICS[bucket].refDisplacementL);
      expect(refDisplacementFor(bucket, Number.NaN)).toBe(CLASS_PHYSICS[bucket].refDisplacementL);
    }
  });

  it('carries the last year forward for years after the table', () => {
    for (const bucket of BUCKETS) expect(refDisplacementFor(bucket, 2090)).toBe(refDisplacementFor(bucket, classTrend(bucket, 2090)!.year));
    expect(classTrend('compact', 2090)!.year).toBeLessThan(2090);
  });

  it('returns the hand value when the table lacks the bucket', () => {
    const bogus = 'not-a-class' as ClassBucket;
    expect(classTrend(bogus, 2020)).toBeUndefined();
    // With no hand entry either there is nothing to fall back on, so a real bucket proves the fallback path:
    // a null (out-of-bounds) refit displacement reads as undefined and the accessor answers with the hand value.
    const nulls = BUCKETS.flatMap((b) => [1984, 2000, 2010, 2020].filter((y) => classTrend(b, y)?.displacementL === undefined).map((y) => [b, y] as const));
    for (const [b, y] of nulls) expect(refDisplacementFor(b, y)).toBe(CLASS_PHYSICS[b].refDisplacementL);
  });

  it('tracks the downsized fleet: a 2024 midsize car is no longer measured against a 3.5 L V6', () => {
    expect(refDisplacementFor('midsize', 2024)).toBeLessThanOrEqual(2.8);
    expect(refDisplacementFor('midsize', 1990)).toBeGreaterThan(refDisplacementFor('midsize', 2024));
  });
});

// ---------------------------------------------------------------------------
// The refit itself, on synthetic records
// ---------------------------------------------------------------------------

function rec(over: Partial<RefitRecord> & { year: number }): RefitRecord {
  return {
    vehicleClass: 'Midsize Cars',
    fuelType: 'Regular',
    combinedMpg: 30,
    atvType: '',
    engineDescription: '',
    evMotor: undefined,
    model: 'Test',
    transmission: 'Automatic (S6)',
    evRangeMi: undefined,
    displacementL: 2.5,
    kwhPer100Mi: undefined,
    ...over,
  };
}

const many = (n: number, make: (i: number) => RefitRecord) => Array.from({ length: n }, (_, i) => make(i));

describe('refitClassTrends', () => {
  const yearOf = (rows: ReturnType<typeof refitClassTrends>['midsize'], y: number) => rows[y - FIRST_YEAR];

  it('takes the median displacement and median gas MPG of a year with enough engine cars', () => {
    const displ = [2.0, 2.0, 2.0, 2.4, 2.4, 2.5, 2.5, 2.5, 2.5, 2.5, 3.0, 3.0, 3.5, 3.5, 3.5, 3.5, 3.6]; // 17 cars
    const records = displ.map((d, i) => rec({ year: 2010, displacementL: d, combinedMpg: 20 + i }));
    expect(records.length).toBeGreaterThanOrEqual(MIN_ENGINE_RECORDS);
    const row = yearOf(refitClassTrends(records).midsize, 2010);
    expect(row[0]).toBe(17);
    expect(row[1]).toBe(2.5); // median of the sorted list
    expect(row[2]).toBe(28); // 20..36, median 28
    expect(row[3]).toBe(0);
  });

  it('falls back to the nearest year with 15+ engine records', () => {
    const records = [
      ...many(MIN_ENGINE_RECORDS, () => rec({ year: 2010, displacementL: 2.2 })),
      ...many(MIN_ENGINE_RECORDS, () => rec({ year: 2020, displacementL: 3.0 })),
      ...many(MIN_ENGINE_RECORDS - 1, () => rec({ year: 2018, displacementL: 3.4 })), // one short: not trusted
    ];
    const rows = refitClassTrends(records).midsize;
    expect(yearOf(rows, 2010)[1]).toBe(2.2);
    expect(yearOf(rows, 2018)[0]).toBe(MIN_ENGINE_RECORDS - 1); // its own count stays visible
    expect(yearOf(rows, 2018)[1]).toBe(3); // nearest enough year is 2020, not its own 3.4
    expect(yearOf(rows, 2013)[1]).toBe(2.2); // 3 from 2010 beats 7 from 2020
    expect(yearOf(rows, 2015)[1]).toBe(2.2); // equidistant: the older year wins
  });

  it('leaves buckets with too little data on the hand table (null)', () => {
    const rows = refitClassTrends(many(MIN_ENGINE_RECORDS - 1, () => rec({ year: 2020 }))).midsize;
    expect(rows.every((r) => r[1] === null)).toBe(true);
    // ...and a bucket with no records at all has a row of nulls for every year
    expect(refitClassTrends([]).compact).toHaveLength(1);
  });

  it('excludes EVs and extended-range EVs from displacement and MPG, and reports EV share and kWh', () => {
    const records = [
      ...many(MIN_ENGINE_RECORDS, () => rec({ year: 2022, displacementL: 2.5, combinedMpg: 30 })),
      ...many(MIN_EV_RECORDS, (i) => rec({ year: 2022, fuelType: 'Electricity', atvType: 'EV', displacementL: undefined, combinedMpg: 110, kwhPer100Mi: 28 + i, evMotor: '150 kW AC' })),
      // an extended-range EV with a tiny engine must not drag the median down
      ...many(20, () => rec({ year: 2022, fuelType: 'Premium Gasoline and Electricity', atvType: 'Plug-in Hybrid', displacementL: 0.6, evRangeMi: 150, combinedMpg: 100 })),
    ];
    const row = yearOf(refitClassTrends(records).midsize, 2022);
    expect(row[0]).toBe(MIN_ENGINE_RECORDS);
    expect(row[1]).toBe(2.5);
    expect(row[2]).toBe(30);
    expect(row[3]).toBe(Math.round((100 * (MIN_EV_RECORDS)) / (MIN_ENGINE_RECORDS + MIN_EV_RECORDS + 20))); // 5 of 40
    expect(row[4]).toBe(30); // median of 28..32
  });

  it('reports no kWh figure when a year has too few EV records', () => {
    const records = [
      ...many(MIN_ENGINE_RECORDS, () => rec({ year: 2022 })),
      ...many(MIN_EV_RECORDS - 1, () => rec({ year: 2022, fuelType: 'Electricity', atvType: 'EV', displacementL: undefined, kwhPer100Mi: 30 })),
    ];
    expect(yearOf(refitClassTrends(records).midsize, 2022)[4]).toBeNull();
  });

  it('drops a refit displacement outside the bounds and keeps the hand value', () => {
    const hand = CLASS_PHYSICS.midsize.refDisplacementL;
    const tooBig = hand * (1 + MAX_DEVIATION) + 0.5;
    const fine = hand * (1 + MAX_DEVIATION) - 0.2;
    const records = [
      ...many(MIN_ENGINE_RECORDS, () => rec({ year: 2000, displacementL: Math.round(tooBig * 10) / 10 })),
      ...many(MIN_ENGINE_RECORDS, () => rec({ year: 2001, displacementL: Math.round(fine * 10) / 10 })),
    ];
    const rows = refitClassTrends(records).midsize;
    expect(yearOf(rows, 2000)[1]).toBeNull();
    expect(yearOf(rows, 2001)[1]).toBeCloseTo(fine, 1);
    expect(withinBounds('midsize', tooBig)).toBe(false);
    expect(withinBounds('midsize', fine)).toBe(true);
    expect(withinBounds('midsize', Number.NaN)).toBe(false);
  });

  it('puts records in their EPA size-class bucket', () => {
    const records = [
      ...many(MIN_ENGINE_RECORDS, () => rec({ year: 2020, vehicleClass: 'Standard Pickup Trucks 4WD', displacementL: 5.0 })),
      ...many(MIN_ENGINE_RECORDS, () => rec({ year: 2020, vehicleClass: 'Compact Cars', displacementL: 2.0 })),
    ];
    const t = refitClassTrends(records);
    expect(yearOf(t['pickup-standard'], 2020)[1]).toBe(5);
    expect(yearOf(t.compact, 2020)[1]).toBe(2);
    expect(yearOf(t.midsize, 2020)[1]).toBeNull();
  });

  it('renders a deterministic module that names the generator and has every bucket', () => {
    const table = refitClassTrends(many(MIN_ENGINE_RECORDS, () => rec({ year: 2020 })));
    const src = renderClassTrendsModule(table);
    expect(src).toBe(renderClassTrendsModule(table));
    expect(src).toContain('npm run catalog:refit');
    expect(src).toContain('Do not edit by hand');
    for (const bucket of BUCKETS) expect(src).toContain(`"${bucket}":`);
  });

  it('median handles empty, odd and even lists', () => {
    expect(median([])).toBeUndefined();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });
});
