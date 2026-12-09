import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError, clearFueleconomyCaches } from './fueleconomy';
import {
  VPIC_BASE,
  type VpicDecoded,
  clearVpicCaches,
  decodeVin,
  mapVpicResult,
  matchMake,
  normalizeVin,
  scoreModel,
  scoreOption,
  vinCheckDigitValid,
  vinFormatProblem,
} from './vpic';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeDecoded(overrides: Partial<VpicDecoded> = {}): VpicDecoded {
  return {
    vin: '1FTFW1ET5DFC10312',
    errorCode: '0',
    errorText: '',
    ...overrides,
  };
}

describe('VIN normalization, format validation, and check digit', () => {
  it('normalizes lowercase, whitespace, and dashes', () => {
    expect(normalizeVin(' 1hgcm-8263-3a004352 ')).toBe('1HGCM82633A004352');
    expect(normalizeVin(' 5yj3 e1ea 7kf3 17000\n')).toBe('5YJ3E1EA7KF317000');
  });

  it('reports plain-English format problems and accepts valid 17-char VINs', () => {
    expect(vinFormatProblem('1HGCM82633A004352')).toBeUndefined();
    expect(vinFormatProblem('1HGCM82633A00435')).toContain('17 characters');
    expect(vinFormatProblem('1HGCM82633A0043520')).toContain('17 characters');
    expect(vinFormatProblem('1HGCM82633I004352')).toContain('I, O or Q');
    expect(vinFormatProblem('1HGCM82633O004352')).toContain('I, O or Q');
    expect(vinFormatProblem('1HGCM82633Q004352')).toContain('I, O or Q');
    expect(vinFormatProblem('1HGCM82633A00435!')).toContain('letters and digits');
  });

  it('validates North-American check digits including X', () => {
    expect(vinCheckDigitValid('1HGCM82633A004352')).toBe(true);
    expect(vinCheckDigitValid('1FTFW1ET5DFC10312')).toBe(false);
    expect(vinCheckDigitValid('11111111111111111')).toBe(true);
    expect(vinCheckDigitValid('1M8GDM9AXKP042788')).toBe(true);
    expect(vinCheckDigitValid('11111111X21111111')).toBe(true);
    expect(vinCheckDigitValid('SHORT')).toBe(false);
    expect(vinCheckDigitValid('1HGCM82633O004352')).toBe(false);
  });
});

describe('mapVpicResult', () => {
  it('maps vPIC fields, rounds DisplacementL to 0.1, ignores Not Applicable, and maps turbo', () => {
    const accord = mapVpicResult('1HGCM82633A004352', {
      Count: 1,
      Message: 'Results returned successfully',
      Results: [
        {
          ModelYear: '2003',
          Make: 'HONDA',
          Model: 'Accord',
          Trim: 'EX-V6',
          Series: 'Not Applicable',
          DisplacementL: '2.998832712',
          EngineCylinders: '6',
          FuelTypePrimary: 'Gasoline',
          FuelTypeSecondary: '',
          DriveType: 'Not Applicable',
          TransmissionStyle: 'Automatic',
          TransmissionSpeeds: '5',
          BodyClass: 'Coupe',
          ElectrificationLevel: '',
          EngineHP: '240',
          Turbo: 'No',
          ErrorCode: '0',
          ErrorText: '0 - VIN decoded clean.',
        },
      ],
    });

    expect(accord).toEqual({
      vin: '1HGCM82633A004352',
      errorCode: '0',
      errorText: '0 - VIN decoded clean.',
      year: 2003,
      make: 'HONDA',
      model: 'Accord',
      trim: 'EX-V6',
      series: undefined,
      displacementL: 3,
      cylinders: 6,
      fuelType: 'Gasoline',
      fuelTypeSecondary: undefined,
      driveType: undefined,
      horsepower: 240,
      bodyClass: 'Coupe',
      electrificationLevel: undefined,
      transmissionStyle: 'Automatic',
      transmissionSpeeds: 5,
      turbo: false,
    });

    const turboYes = mapVpicResult('1FTFW1ET5DFC10312', {
      Results: [{ ModelYear: '2013', Make: 'FORD', DisplacementL: '3.46', Turbo: 'Yes' }],
    });
    expect(turboYes.displacementL).toBe(3.5);
    expect(turboYes.turbo).toBe(true);

    const turboEmpty = mapVpicResult('1FTFW1ET5DFC10312', {
      Results: [{ ModelYear: '2013', Make: 'FORD', Turbo: '' }],
    });
    expect(turboEmpty.turbo).toBeUndefined();
  });

  it('throws UpstreamError(502) when Results is missing or empty', () => {
    expect(() => mapVpicResult('1HGCM82633A004352', null)).toThrow(UpstreamError);
    expect(() => mapVpicResult('1HGCM82633A004352', {})).toThrow(UpstreamError);
    expect(() => mapVpicResult('1HGCM82633A004352', { Results: [] })).toThrow(UpstreamError);
    try {
      mapVpicResult('1HGCM82633A004352', {});
    } catch (err) {
      expect((err as UpstreamError).status).toBe(502);
      expect((err as UpstreamError).code).toBe('UPSTREAM_FAILED');
    }
  });
});

describe('matchMake', () => {
  const makes = ['BMW', 'Ford', 'Honda', 'McLaren Automotive', 'Mercedes-Benz', 'Toyota'];

  it('matches exact compact spellings, prefixes, and returns undefined for unknown makes', () => {
    expect(matchMake('FORD', makes)).toBe('Ford');
    expect(matchMake('MERCEDES-BENZ', makes)).toBe('Mercedes-Benz');
    expect(matchMake('MCLAREN', makes)).toBe('McLaren Automotive');
    expect(matchMake('UNKNOWN MOTORS', makes)).toBeUndefined();
    expect(matchMake('', makes)).toBeUndefined();
  });
});

describe('scoreModel', () => {
  it('ranks F-150 4WD gasoline above 2WD, FFV, and unrelated models', () => {
    const f150 = makeDecoded({
      year: 2013,
      make: 'FORD',
      model: 'F-150',
      fuelType: 'Gasoline',
      driveType: '4WD/4-Wheel Drive/4x4',
      bodyClass: 'Pickup',
    });

    const s4wd = scoreModel(f150, 'F150 Pickup 4WD');
    const s2wd = scoreModel(f150, 'F150 Pickup 2WD');
    const sFfv = scoreModel(f150, 'F150 Pickup 4WD FFV');
    const sMustang = scoreModel(f150, 'Mustang');

    expect(s4wd).toBeGreaterThan(s2wd);
    expect(s4wd).toBeGreaterThan(sFfv);
    expect(sMustang).toBeLessThan(20);
  });

  it('does not match MX-5 to CX-5 2WD', () => {
    const mx5 = makeDecoded({ year: 2020, make: 'MAZDA', model: 'MX-5' });
    expect(scoreModel(mx5, 'CX-5 2WD')).toBeLessThan(20);
    expect(scoreModel(mx5, 'MX-5')).toBeGreaterThanOrEqual(20);
  });

  it('matches vPIC models that carry the make ("Mazda3") to EPA names that drop it ("3 4-Door 2WD")', () => {
    const hatch = makeDecoded({ year: 2025, make: 'MAZDA', model: 'Mazda3', driveType: 'FWD/Front Wheel Drive', bodyClass: 'Hatchback/Liftback/Notchback' });
    expect(scoreModel(hatch, '3 5-Door 2WD')).toBeGreaterThanOrEqual(20);
    expect(scoreModel(hatch, '3 5-Door 2WD')).toBeGreaterThan(scoreModel(hatch, '3 4-Door 2WD'));
    expect(scoreModel(hatch, 'CX-5 2WD')).toBeLessThan(20);
    const m6 = makeDecoded({ year: 2020, make: 'MAZDA', model: 'Mazda6' });
    expect(scoreModel(m6, '6')).toBeGreaterThanOrEqual(20);
  });

  it('matches Tesla Model 3 to Model 3 Long Range AWD', () => {
    const model3 = makeDecoded({
      year: 2019,
      make: 'TESLA',
      model: 'Model 3',
      fuelType: 'Electric',
      electrificationLevel: 'BEV (Battery Electric Vehicle)',
    });
    expect(scoreModel(model3, 'Model 3 Long Range AWD')).toBeGreaterThanOrEqual(20);
  });

  it('ranks "3 5-Door" above "3 4-Door" for a hatchback Mazda3 (EPA now writes 5-Door/4-Door)', () => {
    const mazda3 = makeDecoded({
      year: 2025,
      make: 'MAZDA',
      model: '3',
      driveType: 'FWD/Front Wheel Drive',
      bodyClass: 'Hatchback/Liftback/Notchback',
    });
    expect(scoreModel(mazda3, '3 5-Door 2WD')).toBeGreaterThan(scoreModel(mazda3, '3 4-Door 2WD'));

    const sedan = makeDecoded({ year: 2025, make: 'MAZDA', model: '3', driveType: 'FWD/Front Wheel Drive', bodyClass: 'Sedan/Saloon' });
    expect(scoreModel(sedan, '3 4-Door 2WD')).toBeGreaterThan(scoreModel(sedan, '3 5-Door 2WD'));
    for (const name of ['3 5 Door 2WD', '3 5Dr 2WD', '3 Hatchback 2WD']) {
      expect(scoreModel(mazda3, name)).toBeGreaterThan(scoreModel(mazda3, '3 4Dr 2WD'));
    }
  });

  it('prefers Hybrid vs non-Hybrid Camry appropriately', () => {
    const camryHybrid = makeDecoded({
      year: 2021,
      make: 'TOYOTA',
      model: 'Camry',
      trim: 'LE',
      electrificationLevel: 'Strong HEV (Hybrid Electric Vehicle)',
    });
    expect(scoreModel(camryHybrid, 'Camry Hybrid LE')).toBeGreaterThan(scoreModel(camryHybrid, 'Camry LE/SE'));
    expect(scoreModel(camryHybrid, 'Camry Hybrid LE')).toBeGreaterThan(scoreModel(camryHybrid, 'Camry'));

    const camryGas = makeDecoded({
      year: 2021,
      make: 'TOYOTA',
      model: 'Camry',
      trim: 'LE',
    });
    expect(scoreModel(camryGas, 'Camry LE/SE')).toBeGreaterThan(scoreModel(camryGas, 'Camry Hybrid LE'));
  });

  it('prefers Prius Prime over Prius for a PHEV VIN', () => {
    const priusPrime = makeDecoded({
      year: 2021,
      make: 'TOYOTA',
      model: 'Prius',
      electrificationLevel: 'PHEV (Plug-in Hybrid Electric Vehicle)',
    });
    expect(scoreModel(priusPrime, 'Prius Prime')).toBeGreaterThan(scoreModel(priusPrime, 'Prius'));
  });
});

describe('scoreOption', () => {
  it('ranks the matching displacement, cylinder, diesel, turbo, and transmission option first', () => {
    const f150Labels = [
      'Auto (S10), 6 cyl, 2.7 L, Turbo',
      'Auto (S10), 6 cyl, 3.0 L, Diesel, Turbo',
      'Auto (S10), 8 cyl, 5.0 L',
      'Auto (S10), 6 cyl, 3.5 L, Turbo',
    ];

    const ecoBoost = makeDecoded({
      displacementL: 3.5,
      cylinders: 6,
      fuelType: 'Gasoline',
      turbo: true,
      transmissionStyle: 'Automatic',
      transmissionSpeeds: 10,
    });
    const rankedGas = [...f150Labels].sort((a, b) => scoreOption(ecoBoost, b) - scoreOption(ecoBoost, a));
    expect(rankedGas[0]).toBe('Auto (S10), 6 cyl, 3.5 L, Turbo');

    const diesel = makeDecoded({
      displacementL: 3.0,
      cylinders: 6,
      fuelType: 'Diesel',
      turbo: true,
      transmissionStyle: 'Automatic',
      transmissionSpeeds: 10,
    });
    const rankedDiesel = [...f150Labels].sort((a, b) => scoreOption(diesel, b) - scoreOption(diesel, a));
    expect(rankedDiesel[0]).toBe('Auto (S10), 6 cyl, 3.0 L, Diesel, Turbo');

    const manualGt = makeDecoded({
      displacementL: 5.0,
      cylinders: 8,
      fuelType: 'Gasoline',
      turbo: false,
      transmissionStyle: 'Manual',
      transmissionSpeeds: 6,
    });
    const mustangLabels = [
      'Auto (S10), 8 cyl, 5.0 L',
      'Manual 6-spd, 4 cyl, 2.3 L, Turbo',
      'Manual 6-spd, 8 cyl, 5.0 L',
    ];
    const rankedMustang = [...mustangLabels].sort((a, b) => scoreOption(manualGt, b) - scoreOption(manualGt, a));
    expect(rankedMustang[0]).toBe('Manual 6-spd, 8 cyl, 5.0 L');
  });
});

describe('decodeVin end-to-end', () => {
  beforeEach(() => {
    clearVpicCaches();
    clearFueleconomyCaches();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('decodes F-150 VIN, orders 3.5L 4WD option first, tags each option with its EPA model, and adds check-digit warning', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${VPIC_BASE}/DecodeVinValues/1FTFW1ET5DFC10312?format=json`) {
        return jsonResponse({
          Count: 1,
          Results: [
            {
              ModelYear: '2013',
              Make: 'FORD',
              Model: 'F-150',
              Trim: '',
              DisplacementL: '3.5',
              EngineCylinders: '6',
              FuelTypePrimary: 'Gasoline',
              FuelTypeSecondary: '',
              DriveType: '4WD/4-Wheel Drive/4x4',
              TransmissionStyle: '',
              TransmissionSpeeds: '',
              BodyClass: 'Pickup',
              ElectrificationLevel: '',
              EngineHP: '365',
              Turbo: '',
              ErrorCode: '1',
              ErrorText: '1 - Check Digit (9th position) does not calculate properly',
            },
          ],
        });
      }
      if (url.includes('/vehicle/menu/make?year=2013')) {
        return jsonResponse({
          menuItem: [
            { text: 'Ford', value: 'Ford' },
            { text: 'Honda', value: 'Honda' },
          ],
        });
      }
      if (url.includes('/vehicle/menu/model?year=2013&make=Ford')) {
        return jsonResponse({
          menuItem: [
            { text: 'F150 Pickup 2WD', value: 'F150 Pickup 2WD' },
            { text: 'F150 Pickup 4WD', value: 'F150 Pickup 4WD' },
            { text: 'F150 Pickup 4WD FFV', value: 'F150 Pickup 4WD FFV' },
            { text: 'Mustang', value: 'Mustang' },
          ],
        });
      }
      if (url.includes('/vehicle/menu/options?')) {
        const parsed = new URL(url);
        const model = parsed.searchParams.get('model');
        if (model === 'F150 Pickup 4WD') {
          return jsonResponse({
            menuItem: [
              { text: 'Auto (S6), 8 cyl, 5.0 L', value: '33001' },
              { text: 'Auto (S6), 6 cyl, 3.5 L, Turbo', value: '33002' },
            ],
          });
        }
        if (model === 'F150 Pickup 2WD') {
          return jsonResponse({
            menuItem: [{ text: 'Auto (S6), 6 cyl, 3.5 L, Turbo', value: '33003' }],
          });
        }
        if (model === 'F150 Pickup 4WD FFV') {
          return jsonResponse({
            menuItem: [{ text: 'Auto (S6), 6 cyl, 3.7 L, FFV', value: '33004' }],
          });
        }
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await decodeVin('1FTFW1ET5DFC10312');
    expect(res.vin).toBe('1FTFW1ET5DFC10312');
    expect(res.year).toBe(2013);
    expect(res.make).toBe('Ford');
    expect(res.model).toBe('F-150');
    expect(res.displacementL).toBe(3.5);
    expect(res.cylinders).toBe(6);
    expect(res.horsepower).toBe(365);
    expect(res.options.length).toBeGreaterThan(2);
    expect(res.options[0]).toEqual({
      id: 33002,
      label: 'Auto (S6), 6 cyl, 3.5 L, Turbo',
      model: 'F150 Pickup 4WD',
    });
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings![0]).toContain('check digit');
  });

  it('keeps the raw model on options when only one EPA model matches and omits warnings when check digit is valid', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('DecodeVinValues')) {
        return jsonResponse({
          Results: [
            {
              ModelYear: '2003',
              Make: 'HONDA',
              Model: 'Accord',
              Trim: 'EX-V6',
              DisplacementL: '2.998832712',
              EngineCylinders: '6',
              TransmissionStyle: 'Automatic',
              TransmissionSpeeds: '5',
              FuelTypePrimary: 'Gasoline',
              ErrorCode: '0',
            },
          ],
        });
      }
      if (url.includes('/vehicle/menu/make?')) {
        return jsonResponse({ menuItem: { text: 'Honda', value: 'Honda' } });
      }
      if (url.includes('/vehicle/menu/model?')) {
        return jsonResponse({ menuItem: { text: 'Accord', value: 'Accord' } });
      }
      if (url.includes('/vehicle/menu/options?')) {
        return jsonResponse({
          menuItem: [
            { text: 'Manual 5-spd, 4 cyl, 2.4 L', value: '18501' },
            { text: 'Auto (L5), 6 cyl, 3.0 L', value: '18502' },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await decodeVin('1HGCM82633A004352');
    expect(res.year).toBe(2003);
    expect(res.make).toBe('Honda');
    expect(res.warnings).toBeUndefined();
    expect(res.options[0]).toEqual({ id: 18502, label: 'Auto (L5), 6 cyl, 3.0 L', model: 'Accord' });
  });

  it('throws UpstreamError(404, VIN_NOT_DECODED) when vPIC cannot identify year or make', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        Results: [{ ModelYear: '', Make: '', Model: '', ErrorCode: '6,11' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(decodeVin('1HGCM82633A004352')).rejects.toMatchObject({
      status: 404,
      code: 'VIN_NOT_DECODED',
    });
  });

  it('returns decode with empty options and warning when fueleconomy.gov fails', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('DecodeVinValues')) {
        return jsonResponse({
          Results: [{ ModelYear: '2019', Make: 'TESLA', Model: 'Model 3', FuelTypePrimary: 'Electric' }],
        });
      }
      return new Response('Upstream Down', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await decodeVin('5YJ3E1EA2KF317000');
    expect(res.year).toBe(2019);
    expect(res.make).toBe('Tesla');
    expect(res.model).toBe('Model 3');
    expect(res.options).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings![0]).toContain('fueleconomy.gov is not responding');
  });

  it('returns decode with empty options and warning when no EPA match is found', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('DecodeVinValues')) {
        return jsonResponse({
          Results: [{ ModelYear: '2019', Make: 'TESLA', Model: 'Model 3', FuelTypePrimary: 'Electric' }],
        });
      }
      if (url.includes('/vehicle/menu/make?')) {
        return jsonResponse({ menuItem: [{ text: 'Ford', value: 'Ford' }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await decodeVin('5YJ3E1EA2KF317000');
    expect(res.make).toBe('Tesla');
    expect(res.options).toEqual([]);
    expect(res.warnings).toEqual([
      'No matching fueleconomy.gov listing. You can enter the car manually with the details below.',
    ]);
  });

  // Bug in server/lib/vpic.ts:352: `if (matched.options.length === 0 && warnings.length === 0)`
  // suppresses the "No matching fueleconomy.gov listing" warning whenever a check-digit warning is already present.
  it('includes no-EPA-match warning even when the VIN also has a check-digit warning', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('DecodeVinValues')) {
        return jsonResponse({
          Results: [{ ModelYear: '2019', Make: 'TESLA', Model: 'Model 3', FuelTypePrimary: 'Electric' }],
        });
      }
      if (url.includes('/vehicle/menu/make?')) {
        return jsonResponse({ menuItem: [{ text: 'Ford', value: 'Ford' }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await decodeVin('5YJ3E1EA7KF317000');
    expect(res.options).toEqual([]);
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings).toContain(
      'No matching fueleconomy.gov listing. You can enter the car manually with the details below.',
    );
  });
});
