import { describe, expect, it } from 'vitest';
import { SAMPLE_THRILLING_ROUTE } from '../../shared/fixtures/routes';
import { MX5_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE, withExhilaration } from '../../shared/style';
import type { Prices, RouteCandidate } from '../../shared/types';
import { mphToMs, msToMph } from '../../shared/units';
import { buildDrivePlan } from '../routePlan';

const PRICES: Prices = { gasUsdPerGal: 3.15, dieselUsdPerGal: 3.7, electricityUsdPerKwh: 0.17 };

describe('fun (twisty) cues quote the strictest posted limit of the section', () => {
  it('a 55 -> 35 mph twisty section says 35, never 55', () => {
    const len = SAMPLE_THRILLING_ROUTE.lengthM;
    const route: RouteCandidate = {
      ...SAMPLE_THRILLING_ROUTE,
      id: 'mixed-limits',
      speedLimits: [
        { startDistanceM: 0, endDistanceM: 3000, limitMs: mphToMs(35) },
        { startDistanceM: 3000, endDistanceM: 16000, limitMs: mphToMs(55) },
        { startDistanceM: 16000, endDistanceM: len, limitMs: mphToMs(35) },
      ],
    };
    const plan = buildDrivePlan(route, MX5_2020, withExhilaration(DEFAULT_STYLE, 100), PRICES);
    const fun = plan.cues.filter((c) => c.kind === 'fun' && /Twisty section/.test(c.title));
    expect(fun.length).toBeGreaterThan(0);
    let mixed = 0;
    for (const c of fun) {
      const end = c.endDistanceM ?? c.atDistanceM;
      const lims = route.speedLimits.filter((s) => s.endDistanceM > c.atDistanceM && s.startDistanceM < end).map((s) => s.limitMs);
      const said = Number(/never above the (\d+) mph/.exec(c.detail)![1]);
      expect(said).toBe(Math.round(msToMph(Math.min(...lims))));
      if (Math.max(...lims) > Math.min(...lims)) mixed++;
    }
    expect(mixed, 'the fixture must include a section spanning both limits').toBeGreaterThan(0);
  });
});
