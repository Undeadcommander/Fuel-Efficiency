import { describe, expect, it } from 'vitest';
import { buildManualProfile } from '../engine/vehicleProfile';
import { tuneVehicle } from '../engine/vehicleData/tuning';
import { vehicleForRequest } from './vehicleRequest';

describe('vehicleForRequest', () => {
  it('keeps the physics and drops owner data, notes and the VIN', () => {
    const base = buildManualProfile({ year: 2019, make: 'Novus', model: 'Zephyr', powertrain: 'gas', transmission: 'automatic', drivetrain: 'fwd', vehicleClass: 'midsize', cityMpg: 24, highwayMpg: 33 });
    const tuned = tuneVehicle({ ...base, selection: { ...base.selection, vin: '1HGBH41JXMN109186' } }, { horsepower: 190, tires: 'winter', sportMode: true });
    const sent = vehicleForRequest(tuned);
    const wire = JSON.stringify(sent);
    expect(sent.constantSpeedConsumption).toEqual(tuned.constantSpeedConsumption);
    expect(sent.massKg).toBe(tuned.massKg);
    expect(sent.assumptions).toEqual([]);
    for (const key of ['tuning', 'realWorldFactor', 'buildInput', 'epa']) expect(sent).not.toHaveProperty(key);
    expect(wire).not.toContain('1HGBH41JXMN109186');
    expect(wire).not.toContain('sportMode');
  });
});
