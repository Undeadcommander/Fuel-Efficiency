import { describe, expect, it } from 'vitest';
import {
  CIVIC_2020,
  F150_2019,
  FIXTURE_VEHICLES,
  MODEL3_2022,
  MX5_2020,
  PRIUS_2021,
} from '../shared/fixtures/vehicles';
import {
  accelRpm,
  coastDecelMs2,
  coastDistanceM,
  coastSpeedAfter,
  engineEfficiency,
  fuelRate,
  getPhysicsModel,
  maxAccelMs2,
  roadLoadN,
  shiftRpmForAccel,
  steadyConsumptionPer100km,
  stepFuel,
  type PhysicsModel,
} from './physics';

const ICE_FIXTURES = [CIVIC_2020, F150_2019, MX5_2020];
const REGEN_FIXTURES = [PRIUS_2021, MODEL3_2022];

function integrateAccelFuel(
  m: PhysicsModel,
  vStart: number,
  vEnd: number,
  accelMs2: number,
  stepM = 5,
): { fuel: number; distM: number; roadLoadWorkJ: number } {
  const shiftRpm = shiftRpmForAccel(m, accelMs2);
  let v = vStart;
  let distM = 0;
  let fuel = 0;
  let roadLoadWorkJ = 0;
  while (v < vEnd - 1e-6) {
    const vNext = Math.min(vEnd, Math.sqrt(v * v + 2 * accelMs2 * stepM));
    const ds = (vNext * vNext - v * v) / (2 * accelMs2);
    const vAvg = (v + vNext) / 2;
    const rpm = m.kind === 'ev' ? undefined : accelRpm(m, vAvg, shiftRpm);
    const res = stepFuel(m, v, vNext, ds, 0, rpm);
    fuel += res.fuel;
    roadLoadWorkJ += roadLoadN(m, vAvg, 0, 0) * ds;
    distM += ds;
    v = vNext;
  }
  return { fuel, distM, roadLoadWorkJ };
}

function integrateBrakeFuel(
  m: PhysicsModel,
  vStart: number,
  vEnd: number,
  decelMs2: number,
  stepM = 5,
): { fuel: number; distM: number } {
  let v = vStart;
  let distM = 0;
  let fuel = 0;
  while (v > vEnd + 1e-6) {
    const vNextSq = Math.max(vEnd * vEnd, v * v - 2 * decelMs2 * stepM);
    const vNext = Math.sqrt(vNextSq);
    const ds = (v * v - vNext * vNext) / (2 * decelMs2);
    const res = stepFuel(m, v, vNext, ds, 0);
    fuel += res.fuel;
    distM += ds;
    v = vNext;
  }
  return { fuel, distM };
}

describe('physics model', () => {
  describe('calibration', () => {
    it.each(FIXTURE_VEHICLES)('$id reproduces constantSpeedConsumption within 2%', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      for (const pt of vehicle.constantSpeedConsumption) {
        const predicted = steadyConsumptionPer100km(m, pt.speedKmh, 0);
        const relErr = Math.abs(predicted - pt.per100km) / pt.per100km;
        expect(relErr).toBeLessThanOrEqual(0.02);
      }
    });

    it.each(FIXTURE_VEHICLES)('$id interpolates 60 km/h between 50 and 70 km/h points', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      const p50 = vehicle.constantSpeedConsumption.find((p) => p.speedKmh === 50)!.per100km;
      const p70 = vehicle.constantSpeedConsumption.find((p) => p.speedKmh === 70)!.per100km;
      const c60 = steadyConsumptionPer100km(m, 60, 0);
      expect(c60).toBeGreaterThanOrEqual(Math.min(p50, p70) * 0.95);
      expect(c60).toBeLessThanOrEqual(Math.max(p50, p70) * 1.05);
    });
  });

  describe('grades', () => {
    it.each(FIXTURE_VEHICLES)('$id uses more fuel uphill (+4%) than flat than downhill (-2%) at 80 km/h', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      const uphill = steadyConsumptionPer100km(m, 80, 0.04);
      const flat = steadyConsumptionPer100km(m, 80, 0);
      const downhill = steadyConsumptionPer100km(m, 80, -0.02);
      expect(uphill).toBeGreaterThan(flat);
      expect(flat).toBeGreaterThan(downhill);
    });
  });

  describe('deceleration fuel cut-off and idle (ICE)', () => {
    it.each(ICE_FIXTURES)('$id has zero fuelRate during coast-down at 20 m/s (DFCO)', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      const decel = coastDecelMs2(m, 20, 0);
      expect(fuelRate(m, 20, -decel, 0)).toBe(0);
    });

    it('CIVIC and MX5 idle positively; CIVIC idle L/h is between 0.4 and 1.5', () => {
      const civic = getPhysicsModel(CIVIC_2020);
      const civicIdleLh = fuelRate(civic, 0, 0, 0) * 3600;
      expect(civicIdleLh).toBeGreaterThan(0.4);
      expect(civicIdleLh).toBeLessThan(1.5);

      const mx5 = getPhysicsModel(MX5_2020);
      expect(fuelRate(mx5, 0, 0, 0)).toBeGreaterThan(0);
    });

    it('F150 start-stop scales stopped fuel rate by stoppedIdleFraction', () => {
      const f150 = getPhysicsModel(F150_2019);
      const stoppedRate = fuelRate(f150, 0, 0, 0);
      expect(stoppedRate).toBeCloseTo(f150.idleFuelRate * f150.stoppedIdleFraction, 12);
      expect(stoppedRate).toBeLessThan(f150.idleFuelRate);
    });
  });

  describe('regenerative braking (hybrid & EV)', () => {
    it.each(REGEN_FIXTURES)('$id produces negative fuelRate (regen credit) when braking at -2 m/s^2 from 20 m/s', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      expect(fuelRate(m, 20, -2, 0)).toBeLessThan(0);
    });

    it('MODEL3 recovers a plausible fraction of kinetic energy on 0->25->0 m/s round trip', () => {
      const m = getPhysicsModel(MODEL3_2022);
      const accel = integrateAccelFuel(m, 0, 25, 2, 5);
      const brake = integrateBrakeFuel(m, 25, 0, 2, 5);
      expect(brake.fuel).toBeLessThan(0);

      const recoveredKwh = -brake.fuel;
      const ratioTotal = recoveredKwh / accel.fuel;
      expect(ratioTotal).toBeGreaterThanOrEqual(0.3);
      expect(ratioTotal).toBeLessThanOrEqual(0.8);

      const roadLoadKwh = accel.roadLoadWorkJ / m.energyJPerUnit;
      const ratioNetRoadLoad = recoveredKwh / (accel.fuel - roadLoadKwh);
      expect(ratioNetRoadLoad).toBeGreaterThanOrEqual(0.4);
      expect(ratioNetRoadLoad).toBeLessThanOrEqual(0.75);
    });
  });

  describe('engine efficiency map (CIVIC & MX5)', () => {
    it.each([CIVIC_2020, MX5_2020])('$id exhibits expected load, enrichment, rpm, and peak efficiency bounds', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      const eff10 = engineEfficiency(m, 0.1, 2000);
      const eff30 = engineEfficiency(m, 0.3, 2000);
      const eff70 = engineEfficiency(m, 0.7, 2000);
      const eff80 = engineEfficiency(m, 0.8, 2000);
      const eff100 = engineEfficiency(m, 1.0, 2000);
      const eff70HighRpm = engineEfficiency(m, 0.7, 5000);

      expect(eff10).toBeLessThan(eff30);
      expect(eff30).toBeLessThan(eff70);
      expect(eff80).toBeGreaterThanOrEqual(eff100);
      expect(eff70HighRpm).toBeLessThan(eff70);

      const best = Math.max(eff70, eff80, engineEfficiency(m, 0.75, 1800), engineEfficiency(m, 0.75, 2200));
      expect(best).toBeGreaterThanOrEqual(0.25);
      expect(best).toBeLessThanOrEqual(0.4);
    });
  });

  describe('coasting', () => {
    it.each(FIXTURE_VEHICLES)('$id coasting decel, distances, grades, and speed integration behave physically', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      const decelFlat = coastDecelMs2(m, 25, 0);
      // EVs glide at zero power (pure aero + rolling resistance), so MODEL3 is ~0.182 m/s^2 at 25 m/s.
      expect(decelFlat).toBeGreaterThanOrEqual(m.kind === 'ev' ? 0.15 : 0.2);
      expect(decelFlat).toBeLessThanOrEqual(1.0);

      expect(coastDecelMs2(m, 25, -0.08)).toBeLessThan(0);

      const dFlat = coastDistanceM(m, 25, 10, 0);
      expect(Number.isFinite(dFlat)).toBe(true);
      expect(dFlat).toBeGreaterThan(200);

      const dUp = coastDistanceM(m, 25, 10, 0.03);
      expect(dUp).toBeLessThan(dFlat);

      expect(coastDistanceM(m, 25, 10, -0.06)).toBe(Infinity);
      expect(coastDistanceM(m, 10, 20, 0)).toBe(0);

      const dTo15 = coastDistanceM(m, 25, 15, 0);
      const speedAfter = coastSpeedAfter(m, 25, dTo15, 0);
      expect(Math.abs(speedAfter - 15)).toBeLessThanOrEqual(0.6);
    });
  });

  describe('maxAccelMs2', () => {
    it.each(FIXTURE_VEHICLES)('$id maxAccelMs2 is positive, decreases with speed, and drops uphill', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      const a5 = maxAccelMs2(m, 5, 0);
      const a15 = maxAccelMs2(m, 15, 0);
      const a30 = maxAccelMs2(m, 30, 0);
      const a15Up = maxAccelMs2(m, 15, 0.06);

      expect(a5).toBeGreaterThan(0);
      expect(a15).toBeGreaterThan(0);
      expect(a30).toBeGreaterThan(0);
      expect(a30).toBeLessThan(a15);
      expect(a15Up).toBeLessThan(a15);
    });

    it('higher power-to-weight vehicles (F150, MODEL3) exceed CIVIC at 15 m/s', () => {
      const civic = getPhysicsModel(CIVIC_2020);
      const f150 = getPhysicsModel(F150_2019);
      const model3 = getPhysicsModel(MODEL3_2022);
      expect(maxAccelMs2(f150, 15, 0)).toBeGreaterThan(maxAccelMs2(civic, 15, 0));
      expect(maxAccelMs2(model3, 15, 0)).toBeGreaterThan(maxAccelMs2(civic, 15, 0));
    });
  });

  describe('stepFuel', () => {
    it.each(FIXTURE_VEHICLES)('$id stepFuel matches dt = ds / vavg, steady consumption, and standstill zero', (vehicle) => {
      const m = getPhysicsModel(vehicle);
      const accelStep = stepFuel(m, 10, 20, 150, 0);
      expect(accelStep.dt).toBeCloseTo(150 / 15, 10);

      const steady1km = stepFuel(m, 25, 25, 1000, 0);
      const per1kmFromCurve = steadyConsumptionPer100km(m, 90, 0) / 100;
      const relErr = Math.abs(steady1km.fuel - per1kmFromCurve) / per1kmFromCurve;
      expect(relErr).toBeLessThanOrEqual(0.01);

      const standstill = stepFuel(m, 0, 0, 100, 0);
      expect(standstill.fuel).toBe(0);
      expect(standstill.dt).toBe(0);
    });
  });

  describe('hard vs gentle acceleration (CIVIC)', () => {
    it('hard acceleration (2.8 m/s^2) over 300 m does not use less than 0.97x gentle (1.0 m/s^2)', () => {
      const m = getPhysicsModel(CIVIC_2020);
      const gentleAccel = integrateAccelFuel(m, 0, 20, 1.0, 2);
      const gentleCruise = stepFuel(m, 20, 20, 300 - gentleAccel.distM, 0);
      const gentleTotalFuel = gentleAccel.fuel + gentleCruise.fuel;

      const hardAccel = integrateAccelFuel(m, 0, 20, 2.8, 2);
      const hardCruise = stepFuel(m, 20, 20, 300 - hardAccel.distM, 0);
      const hardTotalFuel = hardAccel.fuel + hardCruise.fuel;

      expect(hardTotalFuel).toBeGreaterThanOrEqual(gentleTotalFuel * 0.97);
    });
  });
});
