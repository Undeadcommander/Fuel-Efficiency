import { describe, expect, it } from 'vitest';
import { buildCoachReport } from '../../engine/coach';
import { buildDrivePlan } from '../../engine/routePlan';
import { SAMPLE_ECO_ROUTE } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import { DEFAULT_PRICES } from '../../state/store';
import { buildLegs } from './legs';
import { placeTips, tipsForLegs } from './tipSpots';

const plan = buildDrivePlan(SAMPLE_ECO_ROUTE, CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES);
const { tips } = buildCoachReport(CIVIC_2020, DEFAULT_STYLE, DEFAULT_PRICES);
const placed = placeTips(tips, plan, SAMPLE_ECO_ROUTE);
const total = plan.profile[plan.profile.length - 1].distanceM;

describe('placeTips', () => {
  it('places driving tips on the route and leaves upkeep and climate tips out', () => {
    expect(placed.length).toBeGreaterThan(2);
    expect(placed.length).toBeLessThan(tips.length);
    expect(placed.some((p) => p.tip.category === 'maintenance' || p.tip.category === 'climate')).toBe(false);
    for (const p of placed) {
      expect(p.where).toMatch(/mile \d/);
      let at = 0;
      for (const s of p.spans) {
        expect(s.startM).toBeGreaterThanOrEqual(at);
        expect(s.endM).toBeGreaterThan(s.startM);
        expect(s.endM).toBeLessThanOrEqual(total + 1);
        at = s.endM;
      }
    }
  });

  it('puts each inline tip in one stretch of the drive, three at most', () => {
    const legs = buildLegs(plan.profile, SAMPLE_ECO_ROUTE.maneuvers);
    const inline = tipsForLegs(placed, legs);
    expect(inline.size).toBeGreaterThan(0);
    expect(inline.size).toBeLessThanOrEqual(3);
    expect(new Set([...inline.values()].map((p) => p.tip.id)).size).toBe(inline.size);
  });
});
