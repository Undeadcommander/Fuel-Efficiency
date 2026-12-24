/**
 * Cue calibration & hygiene: specific light cues (decision point, units, uphill physics), red-chance / wait
 * sensitivity, per-light overrides, powertrain wait advice, corridors, a full cue-coverage matrix, a wording scan
 * across every fixture vehicle/style/route, and the +% MPG calibration at exhilaration 25.
 */
import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import { makeSyntheticRoute, SAMPLE_ECO_ROUTE, SAMPLE_ROUTE_RESPONSE, SAMPLE_THRILLING_ROUTE } from '../../shared/fixtures/routes';
import { CIVIC_2020, F150_2019, FIXTURE_VEHICLES, MODEL3_2022, PRIUS_2021 } from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS, isLight, signalKey } from '../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { DrivePlan, DrivingCue, Prices, RouteCandidate, SignalSettings, TrafficControl, VehicleProfile } from '../../shared/types';
import { mphToMs } from '../../shared/units';
import { analyzeRoute, buildDrivePlan } from '../routePlan';

const PRICES: Prices = { gasUsdPerGal: 3.5, dieselUsdPerGal: 4.0, electricityUsdPerKwh: 0.18 };
const ECO = withExhilaration(DEFAULT_STYLE, 25);
const settings = (patch: Partial<SignalSettings> = {}): SignalSettings => ({ ...DEFAULT_SIGNAL_SETTINGS, ...patch });

type Ctl = { atM: number; kind: TrafficControl['kind']; crossStreet?: string };

function straight(opts: {
  id: string;
  lengthM?: number;
  mph?: number;
  limits?: Array<{ untilM: number; mph: number }>;
  controls?: Ctl[];
  maneuvers?: RouteCandidate['maneuvers'];
  hills?: Array<{ atM: number; widthM: number; heightM: number }>;
}): RouteCandidate {
  const lengthM = opts.lengthM ?? 5000;
  const start = { lat: 37.44, lng: -122.14 };
  return makeSyntheticRoute({
    id: opts.id,
    flavor: 'eco',
    label: opts.id,
    anchors: [start, destination(start, 90, lengthM)],
    hills: opts.hills ?? [],
    baseElevationM: 20,
    speedLimitsMph: opts.limits ?? [{ untilM: lengthM, mph: opts.mph ?? 35 }],
    roads: [{ untilM: lengthM, kind: 'urban' }],
    traffic: [],
    maneuvers: opts.maneuvers ?? [
      { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head east' },
      { distanceM: lengthM, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
    ],
    spacingM: 25,
    controls: opts.controls,
  });
}

const plan = (r: RouteCandidate, v: VehicleProfile, ex: number, s: SignalSettings = DEFAULT_SIGNAL_SETTINGS): DrivePlan =>
  buildDrivePlan(r, v, withExhilaration(DEFAULT_STYLE, ex), PRICES, s);

const cueFor = (p: DrivePlan, c: TrafficControl): DrivingCue | undefined => p.cues.find((x) => x.controlKey === signalKey(c));
const text = (c: DrivingCue) => `${c.title} ${c.detail}`;
const mphNumbers = (s: string): number[] => [...s.matchAll(/(\d+)(?:\s+to\s+~?(\d+))?\s*mph|to ~(\d+) mph/g)].flatMap((m) => [m[1], m[2], m[3]].filter(Boolean).map(Number));

// ---------------------------------------------------------------------------------------------------------------
describe('1. specific light cues', () => {
  const route = straight({ id: 'one-light-specific', controls: [{ atM: 2000, kind: 'signal', crossStreet: 'Oak St' }] });
  const light = route.trafficControls![0];

  for (const [name, v] of [['ICE', CIVIC_2020], ['hybrid', PRIUS_2021], ['EV', MODEL3_2022]] as const) {
    it(`${name}: the decision point is before the light, with US units and a speed-roll expectation`, () => {
      for (const redChance of [0.4, 0.9]) {
        const p = plan(route, v, 25, settings({ redChance }));
        const cue = cueFor(p, light);
        expect(cue, `${name} p=${redChance}`).toBeDefined();
        expect(cue!.atDistanceM).toBeLessThan(light.distanceM);
        expect(cue!.control).toBe('signal');
        expect(cue!.title).toMatch(/\b\d+ ft\b|\b\d+(\.\d)? mi\b/);
        expect(cue!.title).toContain('Oak St');
        expect(cue!.detail).toMatch(/from \d+ (mph )?to ~?\d+ mph|from \d+ (to ~\d+ )?mph|gentle stop/);
        expect(text(cue!)).not.toMatch(/\bkm\b|\bm\/s\b|\bliters?\b/i);
      }
    });
  }

  it('usually-red lights state the speed roll (from X to a lower ~Y mph by the line) or a gentle stop', () => {
    for (const mph of [20, 35]) {
      const r = straight({ id: `one-light-red-${mph}`, mph, controls: [{ atM: 2000, kind: 'signal', crossStreet: 'Oak St' }] });
      const cue = cueFor(plan(r, CIVIC_2020, 25, settings({ redChance: 0.95 })), r.trafficControls![0])!;
      const roll = /from (\d+) to ~(\d+) mph/.exec(cue.detail);
      if (roll) expect(Number(roll[2]), cue.detail).toBeLessThan(Number(roll[1]));
      else expect(cue.detail).toMatch(/\d+ mph to a gentle stop/);
    }
  });

  it('an uphill approach shortens the decision distance before the light vs a flat approach', () => {
    const flat = straight({ id: 'flat-approach', controls: [{ atM: 2000, kind: 'signal', crossStreet: 'Oak St' }] });
    // Light mid-slope on a ~9 % climb (hill centred 600 m beyond it).
    const uphill = straight({
      id: 'uphill-approach',
      controls: [{ atM: 2000, kind: 'signal', crossStreet: 'Oak St' }],
      hills: [{ atM: 2600, widthM: 2400, heightM: 70 }],
    });
    for (const v of [CIVIC_2020, PRIUS_2021, MODEL3_2022, F150_2019]) {
      const s = settings({ redChance: 0.9 });
      const f = cueFor(plan(flat, v, 25, s), flat.trafficControls![0])!;
      const u = cueFor(plan(uphill, v, 25, s), uphill.trafficControls![0])!;
      const dFlat = (f.endDistanceM ?? flat.trafficControls![0].distanceM) - f.atDistanceM;
      const dUp = (u.endDistanceM ?? uphill.trafficControls![0].distanceM) - u.atDistanceM;
      expect(dUp, `${v.id}: uphill ${dUp.toFixed(0)} m vs flat ${dFlat.toFixed(0)} m`).toBeLessThan(dFlat);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('2. red-chance & wait-length sensitivity', () => {
  const route = straight({ id: 'one-light-bands', controls: [{ atM: 2500, kind: 'signal', crossStreet: 'Elm St' }] });
  const light = route.trafficControls![0];
  const limitMph = 35;

  it('low red chance (<= 0.15): short “usually green” cue that holds speed and covers the brake', () => {
    for (const rc of [0, 0.1, 0.15]) {
      const cue = cueFor(plan(route, CIVIC_2020, 25, settings({ redChance: rc })), light)!;
      expect(cue.title).toMatch(/usually green/);
      expect(cue.title).toMatch(/hold/i);
      expect(cue.title).toMatch(/cover the brake/);
      expect(cue.detail).toMatch(/cover the brake/);
      expect(cue.detail).toMatch(/Hold steady at or below the 35 mph limit/);
      // Short lead-in (fixed ~55 m decision point).
      expect(light.distanceM - cue.atDistanceM).toBeLessThanOrEqual(60);
    }
  });

  it('fun styles never exceed the posted limit on a green-light cue', () => {
    for (const ex of [75, 100]) {
      const p = plan(route, CIVIC_2020, ex, settings({ redChance: 0.1 }));
      const cue = cueFor(p, light)!;
      expect(cue.detail).toMatch(/Never run a yellow or red, and stay within the 35 mph limit/);
      for (const n of mphNumbers(text(cue))) expect(n).toBeLessThanOrEqual(limitMph);
      for (const pt of p.profile) expect(pt.speedMs).toBeLessThanOrEqual(mphToMs(limitMph) + 0.05);
    }
  });

  it('medium red chance (0.15..0.5): a decision-point lift-off cue', () => {
    for (const rc of [0.3, 0.4, 0.5]) {
      const cue = cueFor(plan(route, CIVIC_2020, 25, settings({ redChance: rc })), light)!;
      expect(cue.title).toMatch(/if it isn't green by ~.+ out, lift off/);
      expect(cue.title).not.toMatch(/usually/);
      expect(cue.detail).toContain(`Red ~${Math.round(rc * 100)}% of the time`);
    }
  });

  it('more likely red than green (> 0.5): a planned-stop cue that ends with pulling away', () => {
    for (const [rc, often] of [[0.55, 'red more often than not (~55%)'], [0.7, 'usually red (~70%)'], [0.85, 'usually red (~85%)'], [1, 'almost always red']] as const) {
      const cue = cueFor(plan(route, CIVIC_2020, 25, settings({ redChance: rc })), light)!;
      expect(cue.title).toContain(often);
      expect(cue.detail).toMatch(/plan to stop/);
      expect(cue.detail).toMatch(/Lift off at ~.+ and coast to the line/);
      expect(cue.detail).toMatch(/On green, pull away smoothly back to 3\d mph\./);
    }
  });

  it('never tells you to pull away faster than the limit at or just past the light', () => {
    for (const dropAtM of [2450, 2500, 2600]) {
      const r = straight({
        id: `limit-drop-${dropAtM}`,
        limits: [{ untilM: dropAtM, mph: 55 }, { untilM: 5000, mph: 35 }],
        controls: [{ atM: 2500, kind: 'signal', crossStreet: 'Elm St' }],
      });
      const cue = cueFor(plan(r, CIVIC_2020, 25, settings({ redChance: 0.7 })), r.trafficControls![0])!;
      const to = /pull away smoothly (?:back )?to (\d+) mph/.exec(cue.detail);
      expect(to, cue.detail).not.toBeNull();
      expect(Number(to![1]), `drop at ${dropAtM}: ${cue.detail}`).toBeLessThanOrEqual(35);
    }
  });

  describe('the drawn speeds follow each light’s red chance', () => {
    const two = straight({
      id: 'two-lights-strip',
      controls: [1500, 3500].map((atM, i) => ({ atM, kind: 'signal' as const, crossStreet: `${i + 1}th Ave` })),
    });
    const [first, second] = two.trafficControls!;
    const slowest = (p: DrivePlan, atM: number) => Math.min(...p.profile.filter((x) => Math.abs(x.distanceM - atM) <= 30).map((x) => x.speedMs));
    const at = (overrides: Record<string, number>, v = CIVIC_2020) => plan(two, v, 25, settings({ redChance: 0.4, overrides }));

    it('cruises through at 50% or less and stops above it, at that light only', () => {
      for (const v of [CIVIC_2020, PRIUS_2021, MODEL3_2022]) {
        for (const p of [0, 0.5]) expect(slowest(at({ [signalKey(first)]: p }, v), first.distanceM), v.id).toBeGreaterThan(mphToMs(30));
        for (const p of [0.55, 1]) {
          const stop = at({ [signalKey(first)]: p }, v);
          expect(slowest(stop, first.distanceM), v.id).toBe(0);
          expect(slowest(stop, second.distanceM), v.id).toBeGreaterThan(mphToMs(30));
        }
      }
    });

    it('draws slowing down before the light and pulling away after it, within the limit', () => {
      const stop = at({ [signalKey(first)]: 1 });
      const modes = (a: number, b: number) => new Set(stop.profile.filter((x) => x.distanceM > a && x.distanceM < b).map((x) => x.mode));
      expect(modes(first.distanceM - 150, first.distanceM - 5)).toContain('coast');
      expect(modes(first.distanceM - 60, first.distanceM - 5)).toContain('brake');
      expect(modes(first.distanceM + 5, first.distanceM + 60)).toEqual(new Set(['accelerate']));
      for (const x of stop.profile) expect(x.speedMs).toBeLessThanOrEqual((x.limitMs ?? Infinity) + 0.05);
    });

    it('is a picture of the likely drive: fuel and time still count the chance once', () => {
      const [low, high] = [at({ [signalKey(first)]: 0.5 }), at({ [signalKey(first)]: 0.51 })];
      expect(Math.abs(high.travelTimeS - low.travelTimeS)).toBeLessThanOrEqual(1);
      expect(high.estimate.liters! - low.estimate.liters!).toBeLessThan(0.001);
    });
  });

  describe('per-light overrides change only that light’s cue text', () => {
    const four = straight({
      id: 'four-spaced',
      controls: [1000, 2000, 3000, 4000].map((atM, i) => ({ atM, kind: 'signal' as const, crossStreet: `${i + 1}th Ave` })),
    });
    const target = four.trafficControls![1];
    const base = plan(four, CIVIC_2020, 25, settings());

    it('red-chance override', () => {
      const over = plan(four, CIVIC_2020, 25, settings({ overrides: { [signalKey(target)]: 0.95 } }));
      for (const c of four.trafficControls!) {
        const a = cueFor(base, c)!;
        const b = cueFor(over, c)!;
        if (signalKey(c) === signalKey(target)) {
          expect(b.title).not.toBe(a.title);
          expect(b.title).toMatch(/almost always red/);
        } else {
          expect(b.title).toBe(a.title);
          expect(b.detail).toBe(a.detail);
          expect(b.atDistanceM).toBe(a.atDistanceM);
        }
      }
    });

    it('wait override (adds long-wait advice to that light only)', () => {
      const over = plan(four, CIVIC_2020, 25, settings({ waitOverrides: { [signalKey(target)]: 150 } }));
      for (const c of four.trafficControls!) {
        const a = cueFor(base, c)!;
        const b = cueFor(over, c)!;
        if (signalKey(c) === signalKey(target)) {
          expect(a.detail).not.toMatch(/Expected wait/);
          expect(b.detail).toMatch(/Expected wait ~150 s/);
          expect(b.title).toBe(a.title);
        } else {
          expect(b.title).toBe(a.title);
          expect(b.detail).toBe(a.detail);
        }
      }
    });
  });

  describe('long waits (>= 60 s) add powertrain-specific advice', () => {
    const wait = (v: VehicleProfile, redWaitS: number) =>
      cueFor(plan(route, v, 25, settings({ redChance: 0.9, redWaitS })), light)!;
    const manualOff = /\b(turn|switch)\s+(off\s+)?(the|your)\s+(engine|car)\b|\bturn\s+(the\s+|your\s+)?(engine|car)\s+off\b|\bkill the engine\b|\bshut (it|the engine|your engine) off yourself\b/i;

    it('start-stop ICE: let start-stop shut the engine off, do not creep', () => {
      expect(F150_2019.startStop).toBe(true);
      const d = wait(F150_2019, 90).detail;
      expect(d).toMatch(/let start-stop shut the engine off/);
      expect(d).toMatch(/don't creep/);
      expect(d).toMatch(/Expected wait ~90 s/);
      expect(d.replace('let start-stop shut the engine off', '')).not.toMatch(manualOff);
    });

    it('regular ICE: hold the brake, do not creep or rev', () => {
      expect(CIVIC_2020.startStop).toBe(false);
      const d = wait(CIVIC_2020, 90).detail;
      expect(d).toMatch(/hold the brake/);
      expect(d).toMatch(/don't creep or rev/);
      expect(d).not.toMatch(/start-stop/);
      expect(d).not.toMatch(manualOff);
    });

    it('hybrid and EV: the engine/motor is already off, waiting costs almost nothing', () => {
      for (const v of [PRIUS_2021, MODEL3_2022]) {
        const d = wait(v, 120).detail;
        expect(d, v.id).toMatch(/engine\/motor is already off/);
        expect(d, v.id).toMatch(/waiting costs almost nothing/);
        expect(d, v.id).not.toMatch(manualOff);
      }
    });

    it('no long-wait advice below 60 s', () => {
      for (const v of [CIVIC_2020, F150_2019, PRIUS_2021, MODEL3_2022]) {
        expect(wait(v, 59).detail, v.id).not.toMatch(/Expected wait/);
        expect(wait(v, 60).detail, v.id).toMatch(/Expected wait ~60 s/);
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('3. close-together lights (corridors)', () => {
  const route = straight({
    id: 'corridor-4',
    mph: 35,
    controls: [1500, 1800, 2100, 2400].map((atM, i) => ({ atM, kind: 'signal' as const, crossStreet: `${i + 1}st Blvd` })),
  });
  const controls = route.trafficControls!;
  const limitMs = mphToMs(35);

  it('emits one corridor cue at the start with a legal, style-dependent steady speed', () => {
    const speeds: number[] = [];
    for (const ex of [0, 25, 50, 75, 100]) {
      const p = plan(route, CIVIC_2020, ex);
      const corridor = p.cues.filter((c) => c.kind === 'cruise' && c.control === 'signal');
      expect(corridor, `ex ${ex}`).toHaveLength(1);
      const c = corridor[0];
      expect(c.atDistanceM).toBeLessThan(controls[0].distanceM);
      expect(c.atDistanceM).toBeGreaterThanOrEqual(controls[0].distanceM - 130);
      expect(c.endDistanceM).toBeDefined();
      expect(Math.abs(c.endDistanceM! - controls[controls.length - 1].distanceM)).toBeLessThan(30);
      expect(c.targetSpeedMs!).toBeLessThanOrEqual(limitMs + 1e-9);
      expect(c.detail).toMatch(/fewer stops/);
      expect(c.detail).toMatch(/arrive at the same time/);
      expect(c.title).toMatch(/4 lights in the next/);
      speeds.push(c.targetSpeedMs!);
    }
    expect(speeds[0]).toBeLessThan(speeds[4]);
    expect(speeds[4]).toBeCloseTo(limitMs, 6);
    expect(new Set(speeds.map((s) => s.toFixed(3))).size).toBeGreaterThan(1);
  });

  it('keeps a shortened per-light cue for each light, each with its controlKey', () => {
    for (const rc of [0.4, 0.9]) {
      const p = plan(route, CIVIC_2020, 25, settings({ redChance: rc }));
      const spread = straight({
        id: `spread-4-${rc}`,
        controls: [1000, 2000, 3000, 4000].map((atM, i) => ({ atM, kind: 'signal' as const, crossStreet: `${i + 1}st Blvd` })),
      });
      const ps = plan(spread, CIVIC_2020, 25, settings({ redChance: rc }));
      controls.forEach((c, i) => {
        const cue = cueFor(p, c)!;
        expect(cue, `light ${i}`).toBeDefined();
        expect(cue.kind).not.toBe('cruise');
        // Lead-in no longer than a sight-limited corridor decision (<= 180 m), and shorter than an isolated light’s.
        const lead = (cue.endDistanceM ?? c.distanceM) - cue.atDistanceM;
        expect(lead, `light ${i} lead ${lead}`).toBeLessThanOrEqual(185);
        const iso = cueFor(ps, spread.trafficControls![i])!;
        const isoLead = (iso.endDistanceM ?? spread.trafficControls![i].distanceM) - iso.atDistanceM;
        expect(lead).toBeLessThanOrEqual(isoLead + 1);
        expect(cue.title).toContain(`${i + 1}st Blvd`);
      });
    }
  });

  it('does not emit a corridor cue for only two close lights, or for lights spaced beyond ~410 m', () => {
    const two = straight({ id: 'two-close', controls: [{ atM: 2000, kind: 'signal' }, { atM: 2250, kind: 'signal' }] });
    const wide = straight({ id: 'wide-gaps', controls: [1000, 1500, 2000, 2500].map((atM) => ({ atM, kind: 'signal' as const })) });
    for (const r of [two, wide]) {
      const p = plan(r, CIVIC_2020, 25);
      expect(p.cues.filter((c) => c.kind === 'cruise' && c.control === 'signal'), r.id).toHaveLength(0);
      for (const c of r.trafficControls!) expect(cueFor(p, c), r.id).toBeDefined();
    }
  });

  it('corridor advice follows the lights’ red chances (and per-light overrides) and agrees with the per-light cues', () => {
    const r = straight({
      id: 'corridor-3',
      controls: [800, 1100, 1400].map((atM, i) => ({ atM, kind: 'signal' as const, crossStreet: `${['Ash', 'Birch', 'Cedar'][i]} St` })),
    });
    const [ash, birch, cedar] = r.trafficControls!;
    const corridorOf = (p: DrivePlan) => {
      const cs = p.cues.filter((c) => c.kind === 'cruise' && c.control === 'signal');
      expect(cs).toHaveLength(1);
      return cs[0];
    };
    for (const v of [CIVIC_2020, PRIUS_2021, MODEL3_2022, F150_2019]) {
      // Mostly red: expect stops and coast between lights; never "fewer stops" / "hold a steady" next to "plan to stop".
      const red = plan(r, v, 25, settings({ redChance: 0.7 }));
      const cr = corridorOf(red);
      expect(cr.title, v.id).toMatch(/expect to stop at most of them/);
      expect(text(cr), v.id).not.toMatch(/fewer stops|hold a steady|arrive at the same time/);
      expect(cr.detail, v.id).toMatch(/early to each stop/);
      for (const c of r.trafficControls!) {
        const q = cueFor(red, c)!;
        expect(q, `${v.id} ${c.crossStreet}`).toBeDefined();
        expect(text(q), `${v.id} ${c.crossStreet}`).toMatch(/usually red/);
        expect(text(q), `${v.id} ${c.crossStreet}`).not.toMatch(/hold (your )?speed|carry/);
        expect(q.detail.length, `${v.id} ${c.crossStreet}: short per-light cue`).toBeLessThan(160);
      }
      // Mostly green: hold a steady speed; per-light cues hold speed too.
      const green = plan(r, v, 25, settings({ redChance: 0.1 }));
      const cg = corridorOf(green);
      expect(cg.title, v.id).toMatch(/mostly green, hold a steady ~\d+ mph/);
      expect(cg.detail, v.id).toMatch(/fewer stops/);
      for (const c of r.trafficControls!) expect(cueFor(green, c)!.title, v.id).toMatch(/usually green, hold speed/);
      expect(cg.detail).not.toBe(cr.detail);
    }
    // Per-light overrides count: two of three overridden to red turn a green corridor into "expect to stop"…
    const ov = plan(r, CIVIC_2020, 25, settings({ redChance: 0.1, overrides: { [signalKey(ash)]: 0.95, [signalKey(cedar)]: 0.95 } }));
    expect(corridorOf(ov).title).toMatch(/expect to stop at most of them/);
    expect(corridorOf(ov).detail).toMatch(/Birch St is usually green/);
    // …and one usually-red light in a mixed corridor is named.
    const one = plan(r, CIVIC_2020, 25, settings({ redChance: 0.25, overrides: { [signalKey(birch)]: 0.9 } }));
    expect(corridorOf(one).title).toMatch(/hold a steady/);
    expect(corridorOf(one).detail).toMatch(/Plan to stop at Birch St: usually red/);
    expect(cueFor(one, birch)!.title).toMatch(/usually red \(~90%\)/);
  });

  it('works for every powertrain, with powertrain-appropriate technique and no manual engine shut-off', () => {
    for (const v of [CIVIC_2020, PRIUS_2021, MODEL3_2022, F150_2019]) {
      const c = plan(route, v, 25).cues.find((x) => x.kind === 'cruise' && x.control === 'signal')!;
      expect(c, v.id).toBeDefined();
      expect(c.detail, v.id).toMatch(/zero-power glides|gentle regen|early fuel cut-off/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('4. full cue-coverage matrix', () => {
  const vehicles = [CIVIC_2020, PRIUS_2021, MODEL3_2022, F150_2019];
  for (const route of [SAMPLE_ECO_ROUTE, SAMPLE_THRILLING_ROUTE]) {
    for (const v of vehicles) {
      it(`${route.id} × ${v.id}: every control is named; every non-absorbed light has its own cue (ex 0/50/100)`, () => {
        for (const ex of [0, 50, 100]) {
          const style = withExhilaration(DEFAULT_STYLE, ex);
          const p = buildDrivePlan(route, v, style, PRICES);
          const named = p.cues.map(text);
          for (const c of route.trafficControls!) {
            if (!c.crossStreet) continue;
            expect(
              named.some((t) => t.includes(c.crossStreet!)),
              `${route.id} ${v.id} ex ${ex}: no cue names ${c.kind} at ${c.crossStreet} (@${Math.round(c.distanceM)} m)`,
            ).toBe(true);
          }
          const a = analyzeRoute(route, v, style);
          for (const d of a.controlDeltas) {
            if (!isLight(d.control.kind) || d.drawnAsStop || d.site.absorbed) continue;
            expect(
              p.cues.some((cue) => cue.controlKey === signalKey(d.control)),
              `${route.id} ${v.id} ex ${ex}: light @${Math.round(d.site.distanceM)} m (${d.control.crossStreet ?? 'unnamed'}) has no cue with its controlKey`,
            ).toBe(true);
          }
        }
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
describe('5. wording & text hygiene', () => {
  /** Synthetic route: stop signs, all-way stops, a corridor of lights, a crosswalk light, a yield, hills, and a turn stop. */
  const synthetic = straight({
    id: 'hygiene-synthetic',
    lengthM: 7000,
    mph: 30,
    hills: [
      { atM: 1500, widthM: 1600, heightM: 45 },
      { atM: 5200, widthM: 1800, heightM: -40 },
    ],
    maneuvers: [
      { distanceM: 0, type: 'depart', likelyStop: false, instruction: 'Head east' },
      { distanceM: 6000, type: 'turn-right', likelyStop: true, street: 'Pine St', instruction: 'Turn right onto Pine St' },
      { distanceM: 7000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
    ],
    controls: [
      { atM: 500, kind: 'stop-sign', crossStreet: 'Maple Ct' },
      { atM: 1100, kind: 'all-way-stop', crossStreet: 'Birch Ln' },
      { atM: 1800, kind: 'signal', crossStreet: 'Cedar Ave' },
      { atM: 2000, kind: 'pedestrian-signal', crossStreet: 'School Xing' },
      { atM: 2150, kind: 'signal', crossStreet: 'Dogwood Dr' },
      { atM: 2300, kind: 'signal', crossStreet: 'Elm St' },
      { atM: 2450, kind: 'signal', crossStreet: 'Fir Rd' },
      { atM: 3000, kind: 'yield', crossStreet: 'Gum Way' },
      { atM: 3500, kind: 'stop-sign', crossStreet: 'Hazel St' },
      { atM: 4200, kind: 'signal', crossStreet: 'Ivy Ave' },
      { atM: 4800, kind: 'all-way-stop', crossStreet: 'Juniper Rd' },
      { atM: 5500, kind: 'signal', crossStreet: 'Kiwi Pl' },
      { atM: 6000, kind: 'signal', crossStreet: 'Pine St' },
    ],
  });

  const routes: RouteCandidate[] = [...SAMPLE_ROUTE_RESPONSE.candidates, synthetic];
  const STYLES = [0, 25, 50, 75, 100];
  const QUEUE_PHRASE = 'Rolling up slowly often means the queue moves before you fully stop';

  /** Plans for every fixture vehicle × style × route, built once. */
  const allPlans: Array<{ label: string; route: RouteCandidate; plan: DrivePlan }> = [];
  for (const route of routes) {
    for (const v of FIXTURE_VEHICLES) {
      for (const ex of STYLES) {
        allPlans.push({ label: `${route.id} × ${v.id} × ex ${ex}`, route, plan: buildDrivePlan(route, v, withExhilaration(DEFAULT_STYLE, ex), PRICES) });
      }
    }
  }

  const limitAt = (route: RouteCandidate, m: number) => route.speedLimits.find((s) => m >= s.startDistanceM && m <= s.endDistanceM)?.limitMs;
  const maxLimitOver = (route: RouteCandidate, a: number, b: number) =>
    Math.max(...route.speedLimits.filter((s) => s.endDistanceM >= a && s.startDistanceM <= b).map((s) => s.limitMs));

  it('the synthetic route really has stop signs, all-way stops and a corridor', () => {
    const p = plan(synthetic, CIVIC_2020, 25);
    expect(p.cues.some((c) => c.control === 'stop-sign')).toBe(true);
    expect(p.cues.some((c) => c.control === 'all-way-stop')).toBe(true);
    expect(p.cues.some((c) => c.kind === 'cruise' && c.control === 'signal')).toBe(true);
  });

  it('never says “rolling up slowly … queue moves” on or into a stop sign / all-way stop', () => {
    for (const { label, route, plan: p } of allPlans) {
      const signs = (route.trafficControls ?? []).filter((c) => c.kind === 'stop-sign' || c.kind === 'all-way-stop');
      for (const c of p.cues) {
        if (c.control === 'stop-sign' || c.control === 'all-way-stop' || /stop sign|all-way stop/i.test(c.title)) {
          expect(text(c), `${label}: ${c.title}`).not.toContain(QUEUE_PHRASE);
        }
        // Any coast/brake/stop cue that ends at a stop sign or all-way stop.
        if ((c.kind === 'coast' || c.kind === 'brake' || c.kind === 'stop') && c.endDistanceM !== undefined) {
          const endsAtSign = signs.some((s) => Math.abs(s.distanceM - c.endDistanceM!) <= 60);
          if (endsAtSign) expect(text(c), `${label}: ${c.title}`).not.toContain(QUEUE_PHRASE);
        }
      }
    }
  });

  it('no repeated words, “0 mph”, “0.0 mi”, SI units, or unit-less/garbled numbers in any cue', () => {
    for (const { label, plan: p } of allPlans) {
      for (const c of p.cues) {
        for (const field of [c.title, c.detail]) {
          expect(field, `${label}: repeated word in “${field}”`).not.toMatch(/\b([a-z]+)\s+\1\b/i);
          expect(field, `${label}: “0 mph” in “${field}”`).not.toMatch(/(^|[^\d.])0 mph/);
          expect(field, `${label}: “0.0 mi” in “${field}”`).not.toMatch(/(^|[^\d.])0\.0 mi\b/);
          expect(field, `${label}: SI unit in “${field}”`).not.toMatch(/\bkm\b|\bkm\/h\b|\bm\/s\b|\bliters?\b|\bkph\b/i);
          expect(field, `${label}: NaN/undefined in “${field}”`).not.toMatch(/NaN|undefined|Infinity|\[object/);
        }
      }
      for (const line of p.summary) {
        expect(line, `${label}: summary “${line}”`).not.toMatch(/\b([a-z]+)\s+\1\b/i);
        expect(line, `${label}: summary “${line}”`).not.toMatch(/NaN|undefined|Infinity/);
      }
    }
  });

  it('never advises speeding or running a red/yellow', () => {
    const unsafe =
      /\b(run|running|blow|beat|jump|ignore)\s+(a|the|that|through)?\s*(red|yellow|amber|light|signal|stop sign)|\b(race|racing)\b|\bspeed through\b|\bexceed(s|ing)?\b|\bfloor it\b|\bflat out\b|\bover the (speed )?limit\b/i;
    const negated = /\b(never|don't|do not|without|no|not|stay within|within|no wheelspin)\b/i;
    for (const { label, route, plan: p } of allPlans) {
      for (const c of p.cues) {
        for (const sentence of text(c).split(/(?<=[.!?:;])\s+/)) {
          if (unsafe.test(sentence)) expect(sentence, `${label}: “${sentence}”`).toMatch(negated);
        }
        // Numeric cue targets stay legal for the stretch they cover.
        if (c.targetSpeedMs !== undefined && c.kind !== 'stop') {
          const top = maxLimitOver(route, c.atDistanceM, c.endDistanceM ?? c.atDistanceM + 25);
          expect(c.targetSpeedMs, `${label}: ${c.title}`).toBeLessThanOrEqual(top + 0.3);
        }
        // Any mph named in a fun/green-light cue never exceeds the posted limit there.
        if (c.control && c.kind !== 'stop') {
          const lim = limitAt(route, c.endDistanceM ?? c.atDistanceM);
          if (lim !== undefined) {
            const limMph = Math.round(lim / 0.44704);
            for (const n of mphNumbers(text(c))) expect(n, `${label}: “${text(c)}”`).toBeLessThanOrEqual(limMph + 1);
          }
        }
      }
      for (const pt of p.profile) {
        if (pt.limitMs !== undefined) {
          expect(pt.speedMs, `${label}: profile @${pt.distanceM}`).toBeLessThanOrEqual(pt.limitMs + 0.05);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('6. calibration at exhilaration 25 (default signals)', () => {
  const ftpLike = (): RouteCandidate => {
    const controls: Ctl[] = [];
    for (let d = 400; d < 7900; d += 400) controls.push({ atM: d, kind: Math.round(d / 400) % 4 === 0 ? 'stop-sign' : 'signal' });
    return straight({ id: 'cal-ftp-like', lengthM: 8000, mph: 30, controls });
  };
  const grid = (mph: number): RouteCandidate => {
    const controls: Ctl[] = [];
    for (let d = 130; d < 4900; d += 130) controls.push({ atM: d, kind: 'signal' });
    return straight({ id: `cal-grid-${mph}`, lengthM: 5000, mph, controls });
  };

  const bands: Array<{ name: string; vehicle: VehicleProfile; min: number; max: number }> = [
    { name: 'ICE Civic', vehicle: CIVIC_2020, min: 0.05, max: 0.2 },
    { name: 'ICE F-150', vehicle: F150_2019, min: 0.05, max: 0.2 },
    { name: 'hybrid Prius', vehicle: PRIUS_2021, min: 0.03, max: 0.15 },
    { name: 'EV Model 3', vehicle: MODEL3_2022, min: 0.05, max: 0.15 },
  ];
  const routes: Array<[string, () => RouteCandidate]> = [
    ['FTP/UDDS-like town route (30 mph, 400 m, lights + stop signs)', ftpLike],
    ['dense signalized grid (25 mph, lights every 130 m)', () => grid(25)],
    ['dense signalized grid (30 mph, lights every 130 m)', () => grid(30)],
  ];

  it('dense 35 mph grid: an EV is inside its band once back-to-back stops at close lights overlap', () => {
    const route = grid(35);
    const p = buildDrivePlan(route, MODEL3_2022, ECO, PRICES, DEFAULT_SIGNAL_SETTINGS);
    const gain = p.estimate.mpg / p.baselineEstimate.mpg - 1;
    expect(gain, `${(gain * 100).toFixed(1)} %`).toBeGreaterThanOrEqual(0.05);
    expect(gain, `${(gain * 100).toFixed(1)} %`).toBeLessThanOrEqual(0.15);
  });

  it('a stop at a light 130 m after another starts from that pull-away: the pair overlap is costed, isolated lights have none', () => {
    const dense = analyzeRoute(grid(30), CIVIC_2020, ECO);
    const lights = dense.controlDeltas.filter((d) => !d.drawnAsStop);
    const paired = lights.filter((d) => d.prevSite);
    expect(paired.length).toBeGreaterThan(lights.length * 0.8);
    for (const d of paired) {
      expect(d.basePairFuel!).toBeGreaterThan(0);
      expect(d.basePairFuel!).toBeLessThanOrEqual(Math.max(0, d.baseFuel) + 1e-12);
      expect(d.planPairFuel!).toBeLessThanOrEqual(Math.max(0, d.planFuel) + 1e-12);
    }
    // 400 m apart: each stop is back to cruise before the next light, so nothing overlaps.
    const town = analyzeRoute(ftpLike(), CIVIC_2020, ECO);
    expect(town.controlDeltas.filter((d) => d.prevSite && (d.planPairFuel! > 0 || d.basePairFuel! > 0))).toHaveLength(0);
  });

  for (const [routeName, make] of routes) {
    describe(routeName, () => {
      const route = make();
      for (const { name, vehicle, min, max } of bands) {
        it(`${name}: +${Math.round(min * 100)}% to +${Math.round(max * 100)}% MPG over the typical driver`, () => {
          const p = buildDrivePlan(route, vehicle, ECO, PRICES, DEFAULT_SIGNAL_SETTINGS);
          const gain = p.estimate.mpg / p.baselineEstimate.mpg - 1;
          expect(gain, `${name}: ${p.estimate.mpg.toFixed(1)} vs ${p.baselineEstimate.mpg.toFixed(1)} → ${(gain * 100).toFixed(1)} %`).toBeGreaterThanOrEqual(min);
          expect(gain, `${name}: ${p.estimate.mpg.toFixed(1)} vs ${p.baselineEstimate.mpg.toFixed(1)} → ${(gain * 100).toFixed(1)} %`).toBeLessThanOrEqual(max);
        });
      }
    });
  }
});
