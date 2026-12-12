import { describe, expect, it } from 'vitest';
import { CIVIC_2020, F150_2019, MX5_2020 } from '../../../shared/fixtures/vehicles';
import { glareAt, lightLevel, sunPosition } from './sun';
import { coldGripLoss, snowGripLoss, tireAssumption } from './tires';
import { confidenceOf, isDrivingWarning, normalizeNwsAlerts, normalizeOpenMeteo, wmoCondition } from './weather';

const T0 = Date.UTC(2026, 11, 12, 18); // seconds-aligned hour
const s = (h: number) => T0 / 1000 + h * 3600;

describe('normalizeOpenMeteo', () => {
  it('combines several models: medians, spread, and per-hour sums from the next timestamp', () => {
    const json = [
      {
        latitude: 37.2,
        longitude: -122,
        elevation: 300,
        timezone: 'America/Los_Angeles',
        hourly: {
          time: [s(0), s(1), s(2)],
          temperature_2m_gfs_seamless: [10, 11, 12],
          temperature_2m_ecmwf_ifs025: [12, 13, 14],
          precipitation_gfs_seamless: [0, 2, 0],
          precipitation_ecmwf_ifs025: [0, 0, 0],
          weather_code_gfs_seamless: [0, 63, 3],
          weather_code_ecmwf_ifs025: [0, 3, 3],
          visibility_gfs_seamless: [20000, 15000, 9000],
          visibility_ecmwf_ifs025: [null, null, null],
        },
      },
    ];
    const data = normalizeOpenMeteo(json, [{ lat: 37.2, lng: -122 }], ['gfs_seamless', 'ecmwf_ifs025']);
    expect(data.timeZone).toBe('America/Los_Angeles');
    expect(data.models).toEqual(['gfs_seamless', 'ecmwf_ifs025']);
    const loc = data.locations[0];
    expect(loc.elevationM).toBe(300);
    expect(loc.hours).toHaveLength(3);
    const h0 = loc.hours[0];
    expect(h0.t).toBe(T0);
    expect(h0.tempC).toBe(11); // median of 10 and 12
    expect(h0.precipMm).toBe(1); // hour 0 takes the sums stamped at hour 1: median of 2 and 0
    expect(h0.spread.precipMm).toBe(2);
    expect(h0.spread.tempC).toBe(2);
    expect(h0.visibilityM).toBe(20000); // only GFS publishes it
    // Codes at the next stamp: rain (GFS) and cloudy (ECMWF): the median of two is the milder one.
    expect(h0.condition).toBe('cloudy');
    // The last hour has no next stamp: no sums or condition, but still temperature.
    expect(loc.hours[2].precipMm).toBeUndefined();
    expect(loc.hours[2].tempC).toBe(13);
  });

  it('reads plain keys for a single model', () => {
    const data = normalizeOpenMeteo(
      { hourly: { time: [s(0), s(1)], temperature_2m: [5, 6], precipitation: [0, 0.4], weather_code: [0, 61] } },
      [{ lat: 1, lng: 2 }],
      ['gfs_seamless'],
    );
    expect(data.locations[0].hours[0]).toMatchObject({ tempC: 5, precipMm: 0.4, condition: 'rain', models: 1 });
    expect(confidenceOf(data.locations[0].hours[0])).toBe('medium');
  });

  it('maps WMO codes like Skylens', () => {
    expect(wmoCondition(0)).toBe('clear');
    expect(wmoCondition(45)).toBe('fog');
    expect(wmoCondition(66)).toBe('freezing-rain');
    expect(wmoCondition(73)).toBe('snow');
    expect(wmoCondition(95)).toBe('thunder');
    expect(wmoCondition(99)).toBe('hail');
    expect(wmoCondition(null)).toBeUndefined();
  });

  it('rates model agreement', () => {
    const base = { t: 0, models: 3, spread: { tempC: 0.5, precipMm: 0.1, precipProb: 5 } };
    expect(confidenceOf(base)).toBe('high');
    expect(confidenceOf({ ...base, spread: { tempC: 0.5, precipMm: 2, precipProb: 5 } })).toBe('low');
    expect(confidenceOf(undefined)).toBe('low');
  });
});

describe('normalizeNwsAlerts', () => {
  const now = Date.parse('2026-12-12T18:00:00Z');
  const feature = (props: Record<string, unknown>) => ({ properties: { id: Math.random().toString(), severity: 'Severe', onset: '2026-12-12T17:00:00Z', ends: '2026-12-13T06:00:00Z', ...props } });

  it('keeps active alerts and marks driving warnings', () => {
    const out = normalizeNwsAlerts(
      {
        features: [
          feature({ event: 'Winter Storm Warning' }),
          feature({ event: 'Red Flag Warning' }),
          feature({ event: 'Wind Advisory', severity: 'Moderate' }),
          feature({ event: 'Flood Watch', ends: '2026-12-12T10:00:00Z' }),
          feature({ event: 'Ice Storm Warning', messageType: 'Cancel' }),
        ],
      },
      now,
    );
    expect(out.map((a) => [a.event, a.drivingWarning])).toEqual([
      ['Winter Storm Warning', true],
      ['Red Flag Warning', false],
      ['Wind Advisory', false],
    ]);
  });

  it('merges overlapping issuances of the same event into one alert', () => {
    const out = normalizeNwsAlerts(
      {
        features: [
          feature({ event: 'Cold Weather Advisory', severity: 'Moderate', ends: '2026-12-12T20:00:00Z', headline: 'until today' }),
          feature({ event: 'Cold Weather Advisory', severity: 'Moderate', onset: '2026-12-12T19:00:00Z', ends: '2026-12-13T17:00:00Z', headline: 'until tomorrow' }),
          feature({ event: 'Cold Weather Advisory', onset: '2026-12-14T19:00:00Z', ends: '2026-12-15T17:00:00Z' }),
        ],
      },
      now,
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      event: 'Cold Weather Advisory',
      headline: 'until tomorrow',
      onset: Date.parse('2026-12-12T17:00:00Z'),
      ends: Date.parse('2026-12-13T17:00:00Z'),
    });
  });

  it('tolerates junk', () => {
    expect(normalizeNwsAlerts(null, now)).toEqual([]);
    expect(normalizeNwsAlerts({ features: [null, { properties: {} }] }, now)).toEqual([]);
    expect(isDrivingWarning('Dense Fog Advisory', 'Minor')).toBe(false);
    expect(isDrivingWarning('Blizzard Warning', 'Extreme')).toBe(true);
  });
});

describe('tires', () => {
  it('assumes class-typical stock tires: performance on sports cars, all-season on everything else (trucks too)', () => {
    expect(tireAssumption(MX5_2020)).toMatchObject({ kind: 'performance', source: 'class-typical' });
    expect(tireAssumption(F150_2019)).toMatchObject({ kind: 'all-season', source: 'class-typical' });
    expect(tireAssumption(CIVIC_2020).kind).toBe('all-season');
    expect(tireAssumption({ ...MX5_2020, tuning: { tires: 'stock' } }).source).toBe('class-typical');
  });

  it("uses the owner's choice when set", () => {
    expect(tireAssumption({ ...MX5_2020, tuning: { tires: 'winter' } })).toMatchObject({ kind: 'winter', source: 'owner' });
    // A sports car on all-season tires, and an everyday car on summer tires, can both say so.
    expect(tireAssumption({ ...MX5_2020, tuning: { tires: 'all-season' } })).toMatchObject({
      kind: 'all-season',
      source: 'owner',
      label: 'All-season tires (you set this)',
    });
    expect(tireAssumption({ ...CIVIC_2020, tuning: { tires: 'performance' } })).toMatchObject({
      kind: 'performance',
      source: 'owner',
      label: 'Performance (summer) tires (you set this)',
    });
  });

  it('loses grip in the cold on summer tires, not on winter tires', () => {
    expect(coldGripLoss('performance', 15)).toBe(0);
    expect(coldGripLoss('performance', 3)).toBeGreaterThan(0.5);
    expect(coldGripLoss('all-season', 3)).toBeLessThan(0.1);
    expect(coldGripLoss('winter', -10)).toBe(0);
    expect(snowGripLoss('performance')).toBeGreaterThan(snowGripLoss('all-season'));
    expect(snowGripLoss('winter')).toBeLessThan(snowGripLoss('all-season'));
  });
});

describe('sun', () => {
  const losGatos = { lat: 37.2358, lng: -121.9624 };
  it('is high at local noon in June and below the horizon at midnight', () => {
    const noon = sunPosition(losGatos, Date.parse('2026-06-21T20:00:00Z')); // ~1 PM PDT (solar noon ~1:10 PM)
    expect(noon.elevationDeg).toBeGreaterThan(70);
    expect(noon.azimuthDeg).toBeGreaterThan(140);
    expect(noon.azimuthDeg).toBeLessThan(220);
    expect(lightLevel(sunPosition(losGatos, Date.parse('2026-06-21T07:00:00Z')).elevationDeg)).toBe('night');
  });

  it('sets in the west and flags glare only when driving into it', () => {
    // ~30 min before sunset on Dec 12 (sunset ~4:50 PM PST = 00:50 UTC).
    const sun = sunPosition(losGatos, Date.parse('2026-12-13T00:20:00Z'));
    expect(sun.elevationDeg).toBeGreaterThan(0);
    expect(sun.elevationDeg).toBeLessThan(15);
    expect(sun.azimuthDeg).toBeGreaterThan(220);
    expect(sun.azimuthDeg).toBeLessThan(260);
    expect(glareAt(sun, sun.azimuthDeg)).toBe(true);
    expect(glareAt(sun, (sun.azimuthDeg + 180) % 360)).toBe(false);
  });
});
