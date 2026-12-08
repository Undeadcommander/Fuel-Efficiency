import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SAMPLE_OPEN_ROAD_DRIVE,
  SAMPLE_SWEEPER_DRIVE,
  SAMPLE_TWISTY_DRIVE,
} from '../../shared/fixtures/drives';
import {
  CIVIC_2020,
  F150_2019,
  FIXTURE_VEHICLES,
  MODEL3_2022,
  MX5_2020,
  PRIUS_2021,
} from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS } from '../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { DriveFit, Prices, SignalSettings, SpiritedDrive, VehicleProfile } from '../../shared/types';
import * as routeScoring from '../routeScoring';
import { personalizeDrives } from './personalize';
import { DRIVE_PRESETS } from './preferences';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };
const DRIVES: SpiritedDrive[] = [SAMPLE_TWISTY_DRIVE, SAMPLE_SWEEPER_DRIVE, SAMPLE_OPEN_ROAD_DRIVE];
const style = (exhilaration: number) => withExhilaration(DEFAULT_STYLE, exhilaration);

const fitFor = (fits: DriveFit[], drive: SpiritedDrive) => {
  const f = fits.find((x) => x.driveId === drive.id);
  if (!f) throw new Error(`no fit for ${drive.id}`);
  return f;
};

describe('personalizeDrives: shape', () => {
  it('returns one fit per drive, ranked 1..n, sorted by fitScore, within 0..100', () => {
    for (const vehicle of FIXTURE_VEHICLES) {
      for (const ex of [0, 50, 100]) {
        const fits = personalizeDrives(DRIVES, vehicle, style(ex), PRICES);
        expect(fits).toHaveLength(DRIVES.length);
        expect(fits.map((f) => f.rank)).toEqual([1, 2, 3]);
        expect(new Set(fits.map((f) => f.driveId))).toEqual(new Set(DRIVES.map((d) => d.id)));
        for (let i = 0; i < fits.length; i++) {
          expect(fits[i].fitScore).toBeGreaterThanOrEqual(0);
          expect(fits[i].fitScore).toBeLessThanOrEqual(100);
          if (i > 0) expect(fits[i].fitScore).toBeLessThanOrEqual(fits[i - 1].fitScore);
          expect(fits[i].verdict.length).toBeGreaterThan(10);
          expect(fits[i].reasons.length).toBeGreaterThanOrEqual(2);
          expect(fits[i].reasons.length).toBeLessThanOrEqual(4);
          expect(fits[i].tips.length).toBeGreaterThanOrEqual(3);
          expect(fits[i].tips.length).toBeLessThanOrEqual(6);
          expect(fits[i].fuel.mpg).toBeGreaterThan(0);
          expect(fits[i].fuel.costUsd).toBeGreaterThan(0);
          expect(fits[i].timeS).toBeGreaterThan(0);
        }
      }
    }
  });

  it('gives tips stable ids and valid categories', () => {
    const cats = new Set(['fun', 'shifting', 'hills', 'braking', 'ev', 'hybrid', 'acceleration', 'cruising', 'coasting']);
    for (const vehicle of FIXTURE_VEHICLES) {
      for (const fit of personalizeDrives(DRIVES, vehicle, style(75), PRICES)) {
        const ids = fit.tips.map((t) => t.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const t of fit.tips) {
          expect(t.id.startsWith(`drive-${fit.driveId}-`)).toBe(true);
          expect(cats.has(t.category)).toBe(true);
        }
      }
    }
  });

  it('is deterministic for the same inputs', () => {
    const a = personalizeDrives(DRIVES, MX5_2020, style(75), PRICES);
    const b = personalizeDrives(DRIVES, MX5_2020, style(75), PRICES);
    expect(b).toEqual(a);
  });

  it('returns [] for no drives', () => {
    expect(personalizeDrives([], MX5_2020, style(50), PRICES)).toEqual([]);
  });

  it('breaks fit ties by funScore, then input order', () => {
    const a: SpiritedDrive = { ...SAMPLE_SWEEPER_DRIVE, id: 'a' };
    const b: SpiritedDrive = { ...SAMPLE_SWEEPER_DRIVE, id: 'b' };
    expect(personalizeDrives([a, b], CIVIC_2020, style(75), PRICES).map((f) => f.driveId)).toEqual(['a', 'b']);
    expect(personalizeDrives([b, a], CIVIC_2020, style(75), PRICES).map((f) => f.driveId)).toEqual(['b', 'a']);
  });
});

describe('personalizeDrives: MX-5 on tight roads', () => {
  it('ranks the twisty drive first at spirited and exhilarating', () => {
    for (const ex of [75, 100]) {
      const fits = personalizeDrives(DRIVES, MX5_2020, style(ex), PRICES);
      expect(fits[0].driveId).toBe(SAMPLE_TWISTY_DRIVE.id);
      expect(fits[0].verdict).toMatch(/MX-5/);
    }
  });

  it('gets a manual-gear shifting tip that names a gear', () => {
    for (const drive of DRIVES) {
      const tip = fitFor(personalizeDrives(DRIVES, MX5_2020, style(75), PRICES), drive).tips.find((t) => t.category === 'shifting');
      expect(tip).toBeDefined();
      expect(tip!.body).toMatch(/\b(2nd|3rd|4th|5th|6th)\b/);
    }
    const twisty = fitFor(personalizeDrives(DRIVES, MX5_2020, style(75), PRICES), SAMPLE_TWISTY_DRIVE);
    expect(twisty.tips.find((t) => t.category === 'shifting')!.body).toMatch(/6-speed manual/);
  });

  it('gives drivetrain-aware corner technique (rear-drive: progressive throttle)', () => {
    const tip = fitFor(personalizeDrives(DRIVES, MX5_2020, style(75), PRICES), SAMPLE_TWISTY_DRIVE).tips.find((t) =>
      t.id.endsWith('-corners'),
    );
    expect(tip?.body).toMatch(/progressively/i);
  });
});

describe('personalizeDrives: F-150 (heavy pickup)', () => {
  it('fits the twisty drive worse than the MX-5 does, with a descent caution', () => {
    for (const ex of [50, 75, 100]) {
      const f150 = fitFor(personalizeDrives(DRIVES, F150_2019, style(ex), PRICES), SAMPLE_TWISTY_DRIVE);
      const mx5 = fitFor(personalizeDrives(DRIVES, MX5_2020, style(ex), PRICES), SAMPLE_TWISTY_DRIVE);
      expect(f150.fitScore).toBeLessThan(mx5.fitScore);
      expect(f150.cautions.some((c) => /descent/i.test(c))).toBe(true);
    }
  });

  it('prefers the sweeper drive over the twisty one', () => {
    for (const ex of [50, 75, 100]) {
      const fits = personalizeDrives(DRIVES, F150_2019, style(ex), PRICES);
      expect(fitFor(fits, SAMPLE_SWEEPER_DRIVE).fitScore).toBeGreaterThan(fitFor(fits, SAMPLE_TWISTY_DRIVE).fitScore);
    }
  });

  it('suggests the better drive in the verdict and warns about hairpins in a long vehicle', () => {
    const fits = personalizeDrives(DRIVES, F150_2019, style(100), PRICES);
    const twisty = fitFor(fits, SAMPLE_TWISTY_DRIVE);
    expect(twisty.verdict).toMatch(/F-150/);
    expect(twisty.verdict).toMatch(/Uvas & McKean Rd loop/);
    expect(twisty.cautions.some((c) => /hairpin/i.test(c))).toBe(true);
  });

  it('gets automatic-transmission mode advice instead of manual gear counts', () => {
    const tip = fitFor(personalizeDrives(DRIVES, F150_2019, style(75), PRICES), SAMPLE_TWISTY_DRIVE).tips.find(
      (t) => t.category === 'shifting',
    );
    expect(tip?.body).toMatch(/manual or sport mode/i);
    expect(tip?.body).toMatch(/10 gears/);
  });
});

describe('personalizeDrives: EVs and hybrids', () => {
  it('gives the Model 3 a regen tip on a drive with a descent, and no gear tip', () => {
    const fit = fitFor(personalizeDrives(DRIVES, MODEL3_2022, style(75), PRICES), SAMPLE_TWISTY_DRIVE);
    const regen = fit.tips.find((t) => t.category === 'ev' && /regen/i.test(t.body));
    expect(regen).toBeDefined();
    expect(fit.tips.some((t) => t.category === 'shifting')).toBe(false);
    expect(fit.tips.some((t) => t.category === 'ev' && t.id.endsWith('-torque'))).toBe(true);
  });

  it('adds an EV range caution (and a lower fit) when the drive is long relative to range', () => {
    const miles = SAMPLE_TWISTY_DRIVE.route.lengthM / 1609.344;
    const shortRange = (ratio: number): VehicleProfile => ({
      ...MODEL3_2022,
      epa: { ...baseEpa(), evRangeMi: miles / ratio },
    });
    const none = fitFor(personalizeDrives(DRIVES, { ...MODEL3_2022, epa: { ...baseEpa(), evRangeMi: miles * 3 } }, style(75), PRICES), SAMPLE_TWISTY_DRIVE);
    const warn = fitFor(personalizeDrives(DRIVES, shortRange(0.8), style(75), PRICES), SAMPLE_TWISTY_DRIVE);
    const strong = fitFor(personalizeDrives(DRIVES, shortRange(0.95), style(75), PRICES), SAMPLE_TWISTY_DRIVE);
    expect(none.cautions.some((c) => /range|charge/i.test(c))).toBe(false);
    expect(warn.cautions.some((c) => /range/i.test(c))).toBe(true);
    expect(strong.cautions.some((c) => /charge fully first/i.test(c))).toBe(true);
    expect(strong.verdict).toMatch(/charge/i);
    expect(warn.fitScore).toBeLessThan(none.fitScore);
    expect(strong.fitScore).toBeLessThan(warn.fitScore);
  });

  it('skips the range check when the EPA range is unknown', () => {
    const fit = fitFor(personalizeDrives(DRIVES, MODEL3_2022, style(75), PRICES), SAMPLE_TWISTY_DRIVE);
    expect(fit.cautions.some((c) => /range/i.test(c))).toBe(false);
  });

  it('gives the hybrid regen advice on descents', () => {
    const fit = fitFor(personalizeDrives(DRIVES, PRIUS_2021, style(75), PRICES), SAMPLE_TWISTY_DRIVE);
    expect(fit.tips.some((t) => t.category === 'hybrid')).toBe(true);
  });
});

describe('personalizeDrives: transmissions', () => {
  it('gives CVT cars mode advice, not a gear number', () => {
    const tip = fitFor(personalizeDrives(DRIVES, CIVIC_2020, style(75), PRICES), SAMPLE_TWISTY_DRIVE).tips.find(
      (t) => t.category === 'shifting',
    );
    expect(tip).toBeDefined();
    expect(tip!.body).toMatch(/\bS\b|sport/i);
    expect(tip!.body).not.toMatch(/\b2nd\b/);
  });

  it('gives front-drive cars the straight-line braking technique', () => {
    const tip = fitFor(personalizeDrives(DRIVES, CIVIC_2020, style(75), PRICES), SAMPLE_TWISTY_DRIVE).tips.find((t) =>
      t.id.endsWith('-corners'),
    );
    expect(tip?.body).toMatch(/straight line/i);
  });
});

describe('personalizeDrives: low-power cars and momentum', () => {
  const slow: VehicleProfile = { ...CIVIC_2020, peakPowerKw: 55, id: 'slow-civic' };

  it('gives a low-power car a momentum tip on the sweeper drive and values it over the twisty one', () => {
    const fits = personalizeDrives(DRIVES, slow, style(75), PRICES);
    const sweep = fitFor(fits, SAMPLE_SWEEPER_DRIVE);
    expect(sweep.tips.some((t) => /momentum/i.test(t.title))).toBe(true);
    expect(sweep.fitScore).toBeGreaterThan(fitFor(fits, SAMPLE_TWISTY_DRIVE).fitScore);
  });

  it('rates a strong car higher than a weak one on the long climb', () => {
    const strong = fitFor(personalizeDrives(DRIVES, CIVIC_2020, style(100), PRICES), SAMPLE_TWISTY_DRIVE);
    const weak = fitFor(personalizeDrives(DRIVES, slow, style(100), PRICES), SAMPLE_TWISTY_DRIVE);
    expect(weak.fitScore).toBeLessThan(strong.fitScore);
  });
});

describe('personalizeDrives: style', () => {
  it('makes the open road relatively better at low exhilaration than at high', () => {
    for (const vehicle of FIXTURE_VEHICLES) {
      const gap = (ex: number) => {
        const fits = personalizeDrives(DRIVES, vehicle, style(ex), PRICES);
        return fitFor(fits, SAMPLE_OPEN_ROAD_DRIVE).fitScore - fitFor(fits, SAMPLE_TWISTY_DRIVE).fitScore;
      };
      expect(gap(0)).toBeGreaterThan(gap(100));
    }
  });

  it('keeps the twisty drive on top for the MX-5 at 100 and lowers its fit at 0', () => {
    const hi = personalizeDrives(DRIVES, MX5_2020, style(100), PRICES);
    const lo = personalizeDrives(DRIVES, MX5_2020, style(0), PRICES);
    expect(hi[0].driveId).toBe(SAMPLE_TWISTY_DRIVE.id);
    expect(fitFor(lo, SAMPLE_TWISTY_DRIVE).fitScore).toBeLessThan(fitFor(hi, SAMPLE_TWISTY_DRIVE).fitScore);
  });

  it('mentions economy in the reasons at low exhilaration', () => {
    const fits = personalizeDrives(DRIVES, CIVIC_2020, style(0), PRICES);
    expect(fits.some((f) => f.reasons.some((r) => /MPG|economical|energy per mile/i.test(r)))).toBe(true);
  });
});

describe('personalizeDrives: unpaved roads', () => {
  const unpaved: SpiritedDrive = {
    ...SAMPLE_SWEEPER_DRIVE,
    id: 'drive-unpaved',
    character: { ...SAMPLE_SWEEPER_DRIVE.character, unpavedShare: 0.3 },
  };

  it('cautions a sedan and lowers its fit', () => {
    const base = fitFor(personalizeDrives([SAMPLE_SWEEPER_DRIVE], CIVIC_2020, style(75), PRICES), SAMPLE_SWEEPER_DRIVE);
    const fit = fitFor(personalizeDrives([unpaved], CIVIC_2020, style(75), PRICES), unpaved);
    expect(fit.cautions.some((c) => /unpaved/i.test(c))).toBe(true);
    expect(fit.fitScore).toBeLessThan(base.fitScore - 5);
  });

  it('still cautions a 4WD pickup but penalizes it far less', () => {
    const sedan = fitFor(personalizeDrives([unpaved], CIVIC_2020, style(75), PRICES), unpaved);
    const sedanBase = fitFor(personalizeDrives([SAMPLE_SWEEPER_DRIVE], CIVIC_2020, style(75), PRICES), SAMPLE_SWEEPER_DRIVE);
    const truck = fitFor(personalizeDrives([unpaved], F150_2019, style(75), PRICES), unpaved);
    const truckBase = fitFor(personalizeDrives([SAMPLE_SWEEPER_DRIVE], F150_2019, style(75), PRICES), SAMPLE_SWEEPER_DRIVE);
    expect(truck.cautions.some((c) => /unpaved/i.test(c))).toBe(true);
    expect(truckBase.fitScore - truck.fitScore).toBeLessThan(sedanBase.fitScore - sedan.fitScore);
  });
});

describe('personalizeDrives: safety wording', () => {
  const BANNED = /exceed|faster than the (speed )?limit|race|racing|drift|floor it|cut the corner|late-apex/i;
  const unpaved: SpiritedDrive = {
    ...SAMPLE_TWISTY_DRIVE,
    id: 'drive-unpaved-twisty',
    character: { ...SAMPLE_TWISTY_DRIVE.character, unpavedShare: 0.3, urbanShare: 0.5, stopsPer10Km: 4 },
  };
  const smallRange: VehicleProfile = { ...MODEL3_2022, epa: { ...baseEpa(), evRangeMi: 30 } };
  const slow: VehicleProfile = { ...CIVIC_2020, peakPowerKw: 55 };

  it('never recommends anything illegal or unsafe, for every vehicle x drive x style', () => {
    const vehicles = [...FIXTURE_VEHICLES, smallRange, slow];
    for (const vehicle of vehicles) {
      for (const ex of [0, 50, 100]) {
        for (const fit of personalizeDrives([...DRIVES, unpaved], vehicle, style(ex), PRICES)) {
          const texts = [fit.verdict, ...fit.reasons, ...fit.cautions, ...fit.tips.flatMap((t) => [t.title, t.body])];
          for (const text of texts) expect(text).not.toMatch(BANNED);
        }
      }
    }
  });
});

describe('personalizeDrives: cost', () => {
  it('personalizes five drives in well under 300 ms', () => {
    const five: SpiritedDrive[] = [
      SAMPLE_TWISTY_DRIVE,
      SAMPLE_SWEEPER_DRIVE,
      SAMPLE_OPEN_ROAD_DRIVE,
      { ...SAMPLE_TWISTY_DRIVE, id: 'd4' },
      { ...SAMPLE_SWEEPER_DRIVE, id: 'd5' },
    ];
    personalizeDrives(five, MX5_2020, style(75), PRICES); // warm up
    const t0 = performance.now();
    personalizeDrives(five, MX5_2020, style(75), PRICES);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(300);
  });
});

describe('personalizeDrives: energy memoization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reuses cached estimateEnergy across preference changes and does not share mutable fuel objects', () => {
    const spy = vi.spyOn(routeScoring, 'scoreRoutes');
    const localDrives: SpiritedDrive[] = [
      { ...SAMPLE_TWISTY_DRIVE, route: { ...SAMPLE_TWISTY_DRIVE.route } },
      { ...SAMPLE_SWEEPER_DRIVE, route: { ...SAMPLE_SWEEPER_DRIVE.route } },
    ];

    const first = personalizeDrives(localDrives, MX5_2020, style(75), PRICES, DEFAULT_SIGNAL_SETTINGS, DRIVE_PRESETS[0].prefs);
    expect(spy).toHaveBeenCalledTimes(2);

    // Mutate returned FuelEstimate to ensure cache stores/returns independent copies.
    const origCost = fitFor(first, localDrives[0]).fuel.costUsd;
    fitFor(first, localDrives[0]).fuel.costUsd = 9999;

    // Switching presets / sliders must hit the WeakMap cache without calling scoreRoutes again.
    const second = personalizeDrives(localDrives, MX5_2020, style(75), PRICES, DEFAULT_SIGNAL_SETTINGS, DRIVE_PRESETS[1].prefs);
    const third = personalizeDrives(
      localDrives,
      MX5_2020,
      style(75),
      PRICES,
      DEFAULT_SIGNAL_SETTINGS,
      { ...DRIVE_PRESETS[2].prefs, maxStopsPer10Mi: 1, highways: 'none' },
    );
    expect(spy).toHaveBeenCalledTimes(2);
    expect(fitFor(second, localDrives[0]).fuel.costUsd).toBe(origCost);
    expect(fitFor(third, localDrives[0]).fuel).toEqual(fitFor(second, localDrives[0]).fuel);
    expect(fitFor(third, localDrives[0]).timeS).toBe(fitFor(second, localDrives[0]).timeS);
  });

  it('invalidates cache when vehicle, style, prices, or signals change, and ignores signal override key order', () => {
    const spy = vi.spyOn(routeScoring, 'scoreRoutes');
    const singleDrive: SpiritedDrive[] = [{ ...SAMPLE_TWISTY_DRIVE, route: { ...SAMPLE_TWISTY_DRIVE.route } }];

    const s1: SignalSettings = {
      ...DEFAULT_SIGNAL_SETTINGS,
      overrides: { '37.1000,-122.1000': 0.2, '37.2000,-122.2000': 0.8 },
    };
    const s1Reordered: SignalSettings = {
      ...DEFAULT_SIGNAL_SETTINGS,
      overrides: { '37.2000,-122.2000': 0.8, '37.1000,-122.1000': 0.2 },
    };

    personalizeDrives(singleDrive, MX5_2020, style(75), PRICES, s1);
    expect(spy).toHaveBeenCalledTimes(1);

    // Same signal overrides in different key order -> cache hit.
    personalizeDrives(singleDrive, { ...MX5_2020 }, style(75), { ...PRICES }, s1Reordered);
    expect(spy).toHaveBeenCalledTimes(1);

    // Vehicle physics field change (even with same vehicle id) -> cache miss.
    personalizeDrives(singleDrive, { ...MX5_2020, massKg: MX5_2020.massKg + 200 }, style(75), PRICES, s1);
    expect(spy).toHaveBeenCalledTimes(2);

    // Style change -> cache miss.
    personalizeDrives(singleDrive, MX5_2020, style(25), PRICES, s1);
    expect(spy).toHaveBeenCalledTimes(3);

    // Prices change -> cache miss.
    personalizeDrives(singleDrive, MX5_2020, style(75), { ...PRICES, gasUsdPerGal: 4.5 }, s1);
    expect(spy).toHaveBeenCalledTimes(4);

    // Signals change -> cache miss.
    personalizeDrives(singleDrive, MX5_2020, style(75), PRICES, { ...s1, redChance: 0.7 });
    expect(spy).toHaveBeenCalledTimes(5);
  });

  it('caps per-route cache entries at 16 and evicts the least recently used entry', () => {
    const spy = vi.spyOn(routeScoring, 'scoreRoutes');
    const singleDrive: SpiritedDrive[] = [{ ...SAMPLE_TWISTY_DRIVE, route: { ...SAMPLE_TWISTY_DRIVE.route } }];

    // Fill 16 distinct price entries (gasUsdPerGal = 1..16).
    for (let p = 1; p <= 16; p++) {
      personalizeDrives(singleDrive, MX5_2020, style(75), { ...PRICES, gasUsdPerGal: p });
    }
    expect(spy).toHaveBeenCalledTimes(16);

    // Adding a 17th evicts entry #1 (gasUsdPerGal = 1).
    personalizeDrives(singleDrive, MX5_2020, style(75), { ...PRICES, gasUsdPerGal: 17 });
    expect(spy).toHaveBeenCalledTimes(17);

    // Entry #2 is still cached.
    personalizeDrives(singleDrive, MX5_2020, style(75), { ...PRICES, gasUsdPerGal: 2 });
    expect(spy).toHaveBeenCalledTimes(17);

    // Entry #1 was evicted, so requesting it recomputes.
    personalizeDrives(singleDrive, MX5_2020, style(75), { ...PRICES, gasUsdPerGal: 1 });
    expect(spy).toHaveBeenCalledTimes(18);
  });
});

/** Minimal EPA record so tests can set evRangeMi. */
function baseEpa(): NonNullable<VehicleProfile['epa']> {
  return {
    id: 1,
    year: 2022,
    make: 'Tesla',
    model: 'Model 3',
    vehicleClass: 'Midsize Cars',
    fuelType: 'Electricity',
    atvType: 'EV',
    cityMpg: 138,
    highwayMpg: 126,
    combinedMpg: 132,
    transmission: 'Automatic (A1)',
    drive: 'Rear-Wheel Drive',
    turbo: false,
    supercharged: false,
    startStop: false,
  };
}
