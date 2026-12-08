import { describe, expect, it } from 'vitest';
import type { VehicleOption } from '../../shared/api';
import type { EpaVehicleRecord } from '../../shared/types';
import { disambiguateOptions } from './optionLabels';

function rec(id: number, extra: Partial<EpaVehicleRecord> = {}): EpaVehicleRecord {
  return {
    id,
    year: 2025,
    make: 'Mazda',
    model: '3 5-Door 4WD',
    vehicleClass: 'Compact Cars',
    fuelType: 'Regular Gasoline',
    cityMpg: 25,
    highwayMpg: 33,
    combinedMpg: 28,
    cylinders: 4,
    displacementL: 2.5,
    transmission: 'Automatic (S6)',
    drive: 'All-Wheel Drive',
    turbo: false,
    supercharged: false,
    startStop: false,
    ...extra,
  };
}

const map = (...records: EpaVehicleRecord[]) => new Map(records.map((r) => [r.id, r]));
const LABEL = 'Auto (S6), 4 cyl, 2.5 L';

describe('disambiguateOptions', () => {
  it('adds only the traits that differ (the Mazda case)', () => {
    const options: VehicleOption[] = [
      { id: 1, label: LABEL },
      { id: 2, label: LABEL },
    ];
    const out = disambiguateOptions(
      options,
      map(rec(1, { cylinderDeactivation: true, startStop: true }), rec(2, { turbo: true, startStop: true })),
    );
    // start-stop is shared, so it is not shown.
    expect(out.map((o) => o.label)).toEqual([`${LABEL} · Cylinder deactivation`, `${LABEL} · Turbo`]);
    expect(out.map((o) => o.id)).toEqual([1, 2]);
  });

  it('orders traits by priority and shows powertrain / mild hybrid', () => {
    const options: VehicleOption[] = [
      { id: 1, label: LABEL },
      { id: 2, label: LABEL },
    ];
    const out = disambiguateOptions(
      options,
      map(
        rec(1, { startStop: true, turbo: true, engineDescription: 'MILD HYBRID' }),
        rec(2, { atvType: 'Hybrid' }),
      ),
    );
    expect(out[0].label).toBe(`${LABEL} · Mild hybrid · Turbo · Start-stop`);
    expect(out[1].label).toBe(`${LABEL} · Hybrid`);
  });

  it('falls back to the combined rating when only MPG differs', () => {
    const options: VehicleOption[] = [
      { id: 1, label: LABEL },
      { id: 2, label: LABEL.toUpperCase() + ' ' },
    ];
    const out = disambiguateOptions(options, map(rec(1, { combinedMpg: 30 }), rec(2, { combinedMpg: 28 })));
    expect(out[0].label).toBe(`${LABEL} · 30 MPG`);
    expect(out[1].label).toBe(`${LABEL.toUpperCase()}  · 28 MPG`);
  });

  it('uses MPGe for electric records', () => {
    const ev = { atvType: 'EV', fuelType: 'Electricity' };
    const out = disambiguateOptions(
      [
        { id: 1, label: 'Auto (A1)' },
        { id: 2, label: 'Auto (A1)' },
      ],
      map(rec(1, { ...ev, combinedMpg: 120 }), rec(2, { ...ev, combinedMpg: 110 })),
    );
    expect(out.map((o) => o.label)).toEqual(['Auto (A1) · 120 MPGe', 'Auto (A1) · 110 MPGe']);
  });

  it('adds the EPA id when records are identical', () => {
    const out = disambiguateOptions(
      [
        { id: 7, label: LABEL },
        { id: 8, label: LABEL },
      ],
      map(rec(7), rec(8)),
    );
    expect(out.map((o) => o.label)).toEqual([`${LABEL} · 28 MPG · EPA #7`, `${LABEL} · 28 MPG · EPA #8`]);
  });

  it('adds the EPA id when a record is missing', () => {
    const out = disambiguateOptions(
      [
        { id: 7, label: LABEL },
        { id: 8, label: LABEL },
      ],
      map(rec(7, { turbo: true })),
    );
    expect(out[1].label).toBe(`${LABEL} · EPA #8`);
    expect(out[0].label).toBe(LABEL);
    expect(new Set(out.map((o) => o.label)).size).toBe(2);
  });

  it('adds ids to every member when no records are available', () => {
    const out = disambiguateOptions(
      [
        { id: 7, label: LABEL },
        { id: 8, label: LABEL },
      ],
      new Map(),
    );
    expect(out.map((o) => o.label)).toEqual([`${LABEL} · EPA #7`, `${LABEL} · EPA #8`]);
  });

  it('leaves unique labels untouched, keeps order and other fields', () => {
    const options: VehicleOption[] = [
      { id: 3, label: 'Manual 6-spd, 4 cyl, 2.5 L', model: 'X' },
      { id: 1, label: LABEL, model: 'X' },
      { id: 2, label: LABEL, model: 'X' },
      { id: 4, label: 'CVT, 4 cyl, 2.0 L' },
    ];
    const out = disambiguateOptions(options, map(rec(1, { turbo: true }), rec(2)));
    expect(out.map((o) => o.id)).toEqual([3, 1, 2, 4]);
    expect(out[0]).toBe(options[0]);
    expect(out[3]).toBe(options[3]);
    expect(out[1]).toEqual({ id: 1, label: `${LABEL} · Turbo`, model: 'X' });
    expect(out[2]).toEqual({ id: 2, label: LABEL, model: 'X' });
  });

  it('does nothing when no label collides', () => {
    const options: VehicleOption[] = [{ id: 1, label: 'A' }, { id: 2, label: 'B' }];
    expect(disambiguateOptions(options, new Map())).toEqual(options);
  });
});
