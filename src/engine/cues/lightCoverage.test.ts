/**
 * Light cue coverage, stop-sign adjacency, merged brake/coast lead-in, and unnamed-light naming.
 */
import { describe, expect, it } from 'vitest';
import { destination } from '../../shared/geo';
import { makeSyntheticRoute } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_SIGNAL_SETTINGS, isLight, signalKey } from '../../shared/signals';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { DrivePlan, Prices, RouteCandidate, SignalSettings, TrafficControl, VehicleProfile } from '../../shared/types';
import { analyzeRoute, buildDrivePlan } from '../routePlan';
import { REAL_ROUTES } from './fixtures/realRoutes';

const PRICES: Prices = { gasUsdPerGal: 3.5, dieselUsdPerGal: 4.0, electricityUsdPerKwh: 0.18 };

type Ctl = { atM: number; kind: TrafficControl['kind']; crossStreet?: string };

function straight(opts: {
  id: string;
  lengthM?: number;
  mph?: number;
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
    speedLimitsMph: [{ untilM: lengthM, mph: opts.mph ?? 35 }],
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

function nearestControl(route: RouteCandidate, nearM: number, predicate: (c: TrafficControl) => boolean): TrafficControl {
  const matches = (route.trafficControls ?? []).filter(predicate);
  if (matches.length === 0) throw new Error(`No matching control near ${nearM} m on ${route.id}`);
  return matches.reduce((best, c) => (Math.abs(c.distanceM - nearM) < Math.abs(best.distanceM - nearM) ? c : best));
}

// ---------------------------------------------------------------------------------------------------------------
describe('3. a light near a stop sign', () => {
  for (const signalAtM of [370, 385]) {
    it(`signal at ${signalAtM} m after a stop sign at 300 m keeps its own cue starting after the stop`, () => {
      const route = straight({
        id: `stop-then-signal-${signalAtM}`,
        lengthM: 5000,
        mph: 35,
        controls: [
          { atM: 300, kind: 'stop-sign', crossStreet: 'Oak St' },
          { atM: signalAtM, kind: 'signal', crossStreet: 'Pine St' },
        ],
      });
      const signal = route.trafficControls!.find((c) => c.kind === 'signal')!;
      const key = signalKey(signal);
      const p = plan(route, CIVIC_2020, 25);

      const keyed = p.cues.filter((c) => c.controlKey === key);
      expect(keyed, `expected 1 cue for ${key}`).toHaveLength(1);
      const cue = keyed[0];
      expect(cue.title.startsWith('Light at Pine St, right after the stop sign:'), `got title "${cue.title}"`).toBe(true);
      expect(cue.atDistanceM).toBeGreaterThan(300);
      expect(cue.atDistanceM).toBeLessThan(signal.distanceM);
      expect(cue.endDistanceM).toBeDefined();
      expect(Math.abs(cue.endDistanceM! - signal.distanceM)).toBeLessThanOrEqual(1);

      expect(p.cues.some((c) => c.kind === 'stop' && c.control === 'stop-sign')).toBe(true);
      for (const c of p.cues) {
        expect(c.detail, c.title).not.toContain('(Signal at');
      }

      const redPlan = plan(route, CIVIC_2020, 25, { ...DEFAULT_SIGNAL_SETTINGS, overrides: { [key]: 0.9 } });
      const redCue = redPlan.cues.find((c) => c.controlKey === key);
      expect(redCue).toBeDefined();
      expect(redCue!.title).toContain('usually red (~90%)');

      const greenPlan = plan(route, CIVIC_2020, 25, { ...DEFAULT_SIGNAL_SETTINGS, overrides: { [key]: 0.05 } });
      const greenCue = greenPlan.cues.find((c) => c.controlKey === key);
      expect(greenCue).toBeDefined();
      expect(greenCue!.title).toContain('usually green');
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
describe('4. real-route coverage', () => {
  const realRouteNames = ['sf_downtown', 'palo_alto', 'freeway'] as const;

  for (const routeName of realRouteNames) {
    const route = REAL_ROUTES[routeName];
    for (const ex of [25, 0, 100]) {
      it(`${routeName} (ex ${ex}): every signal and pedestrian-signal is covered`, () => {
        const style = withExhilaration(DEFAULT_STYLE, ex);
        const p = buildDrivePlan(route, CIVIC_2020, style, PRICES, DEFAULT_SIGNAL_SETTINGS);
        const { controlDeltas } = analyzeRoute(route, CIVIC_2020, style);
        const cueKeys = new Set(p.cues.map((c) => c.controlKey).filter((k): k is string => Boolean(k)));

        const lights = (route.trafficControls ?? []).filter((c) => c.kind === 'signal' || c.kind === 'pedestrian-signal');
        for (const control of lights) {
          const ownKey = signalKey(control);
          const hasOwnCue = cueKeys.has(ownKey);
          const mergedCovered = controlDeltas.some(
            (delta) =>
              cueKeys.has(signalKey(delta.control)) &&
              delta.site.members.some(
                (m) =>
                  m === control ||
                  (signalKey(m) === ownKey && m.kind === control.kind && Math.abs(m.distanceM - control.distanceM) < 1e-6),
              ),
          );
          expect(
            hasOwnCue || mergedCovered,
            `${routeName} (ex ${ex}): uncovered ${control.kind} at ${Math.round(control.distanceM)} m (${control.crossStreet ?? 'unnamed'})`,
          ).toBe(true);
        }
      });
    }
  }

  it('palo_alto: Middlefield Rd signal (~5198 m) has its own keyed cue naming Middlefield Rd', () => {
    const route = REAL_ROUTES.palo_alto;
    const signal = nearestControl(route, 5198, (c) => isLight(c.kind) && c.crossStreet === 'Middlefield Rd');
    const p = plan(route, CIVIC_2020, 25);
    const cue = p.cues.find((c) => c.controlKey === signalKey(signal));
    expect(cue, `no cue keyed to Middlefield Rd at ${signal.distanceM} m`).toBeDefined();
    expect(cue!.title).toContain('Middlefield Rd');
  });

  it('freeway: N El Dorado St signal (~77970 m, before arrival) has its own keyed cue ending at the light and naming destination', () => {
    const route = REAL_ROUTES.freeway;
    const signal = nearestControl(route, 77970, (c) => isLight(c.kind) && c.crossStreet === 'N El Dorado St');
    const p = plan(route, CIVIC_2020, 25);
    const cue = p.cues.find((c) => c.controlKey === signalKey(signal));
    expect(cue, `no cue keyed to N El Dorado St at ${signal.distanceM} m`).toBeDefined();
    expect(cue!.endDistanceM).toBeDefined();
    expect(Math.abs(cue!.endDistanceM! - signal.distanceM)).toBeLessThanOrEqual(1);
    expect(cue!.title).toContain('N El Dorado St');
    expect(cue!.title).toContain('destination');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('5. merged brake/coast cues start by the decision point', () => {
  it('sf_downtown: Stockton St (~70 m) cue starts at least 50 m before its site distance', () => {
    const route = REAL_ROUTES.sf_downtown;
    const stockton = nearestControl(route, 70, (c) => isLight(c.kind) && c.crossStreet === 'Stockton St');
    const key = signalKey(stockton);
    const style = withExhilaration(DEFAULT_STYLE, 25);
    const p = buildDrivePlan(route, CIVIC_2020, style, PRICES, DEFAULT_SIGNAL_SETTINGS);
    const { controlDeltas } = analyzeRoute(route, CIVIC_2020, style);

    const delta = controlDeltas.find((d) => signalKey(d.control) === key);
    expect(delta, `no controlDelta for Stockton St (${key})`).toBeDefined();
    const cue = p.cues.find((c) => c.controlKey === key);
    expect(cue, `no cue for Stockton St (${key})`).toBeDefined();
    expect(delta!.site.distanceM - cue!.atDistanceM, `cue "${cue!.title}" starts at ${cue!.atDistanceM}, site at ${delta!.site.distanceM}`).toBeGreaterThanOrEqual(50);
  });

  for (const routeName of ['sf_downtown', 'palo_alto', 'freeway'] as const) {
    const route = REAL_ROUTES[routeName];
    for (const ex of [0, 25, 100]) {
      it(`${routeName} (ex ${ex}): every non-absorbed keyed brake/coast cue starts by the decision point`, () => {
        const style = withExhilaration(DEFAULT_STYLE, ex);
        const p = buildDrivePlan(route, CIVIC_2020, style, PRICES, DEFAULT_SIGNAL_SETTINGS);
        const { controlDeltas } = analyzeRoute(route, CIVIC_2020, style);

        for (const cue of p.cues) {
          if (!cue.controlKey || (cue.kind !== 'brake' && cue.kind !== 'coast')) continue;
          const matches = controlDeltas.filter((d) => signalKey(d.control) === cue.controlKey);
          if (matches.length === 0) continue;
          const targetM = cue.endDistanceM ?? cue.atDistanceM;
          const delta = matches.reduce((best, d) =>
            Math.abs(d.site.distanceM - targetM) < Math.abs(best.site.distanceM - targetM) ? d : best,
          );
          if (delta.site.absorbed) continue;

          const lead = delta.site.distanceM - cue.atDistanceM;
          const minLead = Math.min(40, delta.site.distanceM - 15);
          expect(
            lead,
            `${routeName} ex ${ex}: "${cue.title}" has lead ${lead.toFixed(1)} m < ${minLead.toFixed(1)} m (site ${delta.site.distanceM.toFixed(1)} m, at ${cue.atDistanceM.toFixed(1)} m)`,
          ).toBeGreaterThanOrEqual(minLead);
        }
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
describe('6. unnamed lights', () => {
  it('sf_downtown: no cue title starts with "Light:" or "Crosswalk light:"', () => {
    const p = plan(REAL_ROUTES.sf_downtown, CIVIC_2020, 25);
    for (const cue of p.cues) {
      expect(cue.title.startsWith('Light:'), cue.title).toBe(false);
      expect(cue.title.startsWith('Crosswalk light:'), cue.title).toBe(false);
    }
  });

  it('palo_alto: unnamed signal near 3581 m uses turn street Embarcadero Rd', () => {
    const route = REAL_ROUTES.palo_alto;
    const signal = nearestControl(route, 3581, (c) => isLight(c.kind) && !c.crossStreet);
    const cue = plan(route, CIVIC_2020, 25).cues.find((c) => c.controlKey === signalKey(signal));
    expect(cue, `no cue for unnamed signal near 3581 m (found ${signal.distanceM} m)`).toBeDefined();
    expect(cue!.title.startsWith('Light at Embarcadero Rd'), `got title "${cue!.title}"`).toBe(true);
  });

  it('palo_alto: Embarcadero Rd signal near 4587 m uses turn street Waverley St', () => {
    const route = REAL_ROUTES.palo_alto;
    const signal = nearestControl(route, 4587, (c) => isLight(c.kind) && c.crossStreet === 'Embarcadero Rd');
    const cue = plan(route, CIVIC_2020, 25).cues.find((c) => c.controlKey === signalKey(signal));
    expect(cue, `no cue for Embarcadero Rd signal near 4587 m (found ${signal.distanceM} m)`).toBeDefined();
    expect(cue!.title.startsWith('Light at Waverley St'), `got title "${cue!.title}"`).toBe(true);
  });

  it('sf_downtown: unnamed signals near 2599 m and 2776 m read "Light ahead"', () => {
    const route = REAL_ROUTES.sf_downtown;
    const p = plan(route, CIVIC_2020, 25);
    for (const nearM of [2599, 2776]) {
      const signal = nearestControl(route, nearM, (c) => isLight(c.kind) && !c.crossStreet);
      const cue = p.cues.find((c) => c.controlKey === signalKey(signal));
      expect(cue, `no cue for unnamed signal near ${nearM} m (found ${signal.distanceM} m)`).toBeDefined();
      expect(cue!.title.startsWith('Light ahead'), `near ${nearM} m: got title "${cue!.title}"`).toBe(true);
    }
  });

  it('synthetic: unnamed light takes a nearby turn street unless it matches the current street or is too far', () => {
    const withTurnElm = straight({
      id: 'unnamed-turn-elm',
      lengthM: 3000,
      mph: 35,
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, street: 'Main St', instruction: 'Head east' },
        { distanceM: 1500, type: 'turn-left', likelyStop: true, street: 'Elm St', instruction: 'Turn left onto Elm St' },
        { distanceM: 3000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
      controls: [{ atM: 1530, kind: 'signal' }],
    });
    const cueElm = plan(withTurnElm, CIVIC_2020, 25).cues.find((c) => c.controlKey === signalKey(withTurnElm.trafficControls![0]));
    expect(cueElm).toBeDefined();
    expect(cueElm!.title.startsWith('Light at Elm St'), `got title "${cueElm!.title}"`).toBe(true);

    const sameStreet = straight({
      id: 'unnamed-turn-main',
      lengthM: 3000,
      mph: 35,
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, street: 'Main St', instruction: 'Head east' },
        { distanceM: 1500, type: 'turn-left', likelyStop: true, street: 'Main St', instruction: 'Turn left onto Main St' },
        { distanceM: 3000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
      controls: [{ atM: 1530, kind: 'signal' }],
    });
    const cueSame = plan(sameStreet, CIVIC_2020, 25).cues.find((c) => c.controlKey === signalKey(sameStreet.trafficControls![0]));
    expect(cueSame).toBeDefined();
    expect(cueSame!.title.startsWith('Light ahead'), `got title "${cueSame!.title}"`).toBe(true);

    const farTurn = straight({
      id: 'unnamed-turn-far',
      lengthM: 3000,
      mph: 35,
      maneuvers: [
        { distanceM: 0, type: 'depart', likelyStop: false, street: 'Main St', instruction: 'Head east' },
        { distanceM: 1700, type: 'turn-left', likelyStop: true, street: 'Elm St', instruction: 'Turn left onto Elm St' },
        { distanceM: 3000, type: 'arrive', likelyStop: true, instruction: 'Arrive' },
      ],
      controls: [{ atM: 1530, kind: 'signal' }],
    });
    const cueFar = plan(farTurn, CIVIC_2020, 25).cues.find((c) => c.controlKey === signalKey(farTurn.trafficControls![0]));
    expect(cueFar).toBeDefined();
    expect(cueFar!.title.startsWith('Light ahead'), `got title "${cueFar!.title}"`).toBe(true);
  });
});
