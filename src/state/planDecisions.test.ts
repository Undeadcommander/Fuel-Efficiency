import { describe, expect, it } from 'vitest';
import { SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE, SAMPLE_THRILLING_ROUTE } from '../shared/fixtures/routes';
import type { RouteCandidate, RouteResponse, ScoredRoute } from '../shared/types';
import { buildTrafficNotice, mergeFlavorResponse, type TrafficNotice } from './planDecisions';

function scoredOf(route: RouteCandidate, totalScore = 80, rank = 1): ScoredRoute {
  return {
    route,
    fuel: { liters: 2, mpg: 35, costUsd: 6, co2Kg: 4.6 },
    timeS: route.travelTimeS,
    funScore: 50,
    efficiencyScore: 75,
    totalScore,
    rank,
    reasons: [],
  };
}

function responseOf(candidates: RouteCandidate[], warnings: string[] = []): RouteResponse {
  return {
    candidates,
    fetchedAt: '2026-12-28T12:00:00.000Z',
    trafficSource: 'tomtom-live',
    warnings,
  };
}

describe('mergeFlavorResponse', () => {
  it('merges an incremental flavor into a complete same-trip answer, keeping warning order', () => {
    const existing = responseOf([SAMPLE_ECO_ROUTE, SAMPLE_FASTEST_ROUTE], ['w-existing', 'w-shared']);
    const fetched = responseOf([SAMPLE_THRILLING_ROUTE], ['w-shared', 'w-new']);
    const merged = mergeFlavorResponse(fetched, existing, { flavors: ['thrilling'], sameInputs: true, existingPartial: false });

    expect(merged.candidates.map((c) => c.id)).toEqual([
      SAMPLE_ECO_ROUTE.id,
      SAMPLE_FASTEST_ROUTE.id,
      SAMPLE_THRILLING_ROUTE.id,
    ]);
    expect(merged.warnings).toEqual(['w-existing', 'w-shared', 'w-new']);
  });

  it('replaces existing candidates of the requested flavor or matching id', () => {
    const oldThrill: RouteCandidate = { ...SAMPLE_THRILLING_ROUTE, id: 'old-thrill', label: 'Old Backroad' };
    const dupId: RouteCandidate = { ...SAMPLE_FASTEST_ROUTE, id: 'new-thrill' };
    const newThrill: RouteCandidate = { ...SAMPLE_THRILLING_ROUTE, id: 'new-thrill', label: 'New Backroad' };
    const existing = responseOf([SAMPLE_ECO_ROUTE, oldThrill, dupId]);
    const fetched = responseOf([newThrill]);

    const merged = mergeFlavorResponse(fetched, existing, { flavors: ['thrilling'], sameInputs: true });
    expect(merged.candidates.map((c) => c.id)).toEqual([SAMPLE_ECO_ROUTE.id, 'new-thrill']);
  });

  it('never merges into a partial response, a different trip, or when no flavors were requested', () => {
    const existing = responseOf([SAMPLE_ECO_ROUTE], ['w-existing']);
    const fetched = responseOf([SAMPLE_THRILLING_ROUTE], ['w-new']);

    expect(mergeFlavorResponse(fetched, existing, { flavors: ['thrilling'], sameInputs: true, existingPartial: true })).toBe(fetched);
    expect(mergeFlavorResponse(fetched, existing, { flavors: ['thrilling'], sameInputs: false, existingPartial: false })).toBe(fetched);
    expect(mergeFlavorResponse(fetched, existing, { flavors: undefined, sameInputs: true, existingPartial: false })).toBe(fetched);
    expect(mergeFlavorResponse(fetched, existing, { flavors: [], sameInputs: true, existingPartial: false })).toBe(fetched);
    expect(mergeFlavorResponse(fetched, undefined, { flavors: ['thrilling'], sameInputs: true, existingPartial: false })).toBe(fetched);
  });
});

describe('buildTrafficNotice', () => {
  const AT = '2026-12-28T12:05:00.000Z';
  const prevNotice: TrafficNotice = { at: '2026-12-28T12:00:00.000Z', kind: 'info', message: 'Old notice' };

  it('clears notices on a fresh (non-refresh) plan and preserves existing notice on silent refresh', () => {
    const eco = scoredOf(SAMPLE_ECO_ROUTE);
    const fast = scoredOf(SAMPLE_FASTEST_ROUTE);
    expect(
      buildTrafficNotice({
        isRefresh: false,
        silent: false,
        existingNotice: prevNotice,
        prevScored: [eco],
        inputsKey: 'trip-1',
        scored: [fast],
        at: AT,
      }),
    ).toBeUndefined();

    expect(
      buildTrafficNotice({
        isRefresh: true,
        silent: true,
        existingNotice: prevNotice,
        prevScored: [eco],
        inputsKey: 'trip-1',
        scored: [fast],
        at: AT,
      }),
    ).toBe(prevNotice);
  });

  it('reports when the previously selected route disappeared from candidates', () => {
    const eco = scoredOf(SAMPLE_ECO_ROUTE);
    const fast = scoredOf(SAMPLE_FASTEST_ROUTE);
    const notice = buildTrafficNotice({
      isRefresh: true,
      silent: false,
      prevScored: [eco, fast],
      prevSelectedRouteId: fast.route.id,
      prevInputsKey: 'trip-1',
      inputsKey: 'trip-1',
      scored: [eco],
      keep: undefined,
      at: AT,
    });
    expect(notice).toEqual({
      at: AT,
      kind: 'route-changed',
      message: `"${fast.route.label}" is no longer among the routes. Your plan is now on "${eco.route.label}".`,
    });
  });

  it('reports an info notice when controls completeness changed and flipped the best route', () => {
    const ecoMissing: RouteCandidate = { ...SAMPLE_ECO_ROUTE, trafficControls: undefined, trafficControlsUnknownSpans: undefined };
    const ecoFull: RouteCandidate = { ...SAMPLE_ECO_ROUTE, trafficControls: [], trafficControlsUnknownSpans: undefined };
    const fast: RouteCandidate = { ...SAMPLE_FASTEST_ROUTE, trafficControls: [], trafficControlsUnknownSpans: undefined };

    const notice = buildTrafficNotice({
      isRefresh: true,
      silent: false,
      prevScored: [scoredOf(ecoMissing), scoredOf(fast)],
      prevSelectedRouteId: ecoMissing.id,
      prevInputsKey: 'trip-1',
      inputsKey: 'trip-1',
      scored: [scoredOf(fast), scoredOf(ecoFull)],
      keep: scoredOf(ecoFull),
      at: AT,
    });
    expect(notice).toEqual({
      at: AT,
      kind: 'info',
      message: `Stop-sign and traffic-light data updated: "${fast.label}" is now the best route for your style (you're still on "${ecoFull.label}"; tap it to switch).`,
    });
  });

  it('reports a traffic route-changed notice when best route flips without controls completeness changing', () => {
    const eco = scoredOf(SAMPLE_ECO_ROUTE);
    const fast = scoredOf(SAMPLE_FASTEST_ROUTE);
    const notice = buildTrafficNotice({
      isRefresh: true,
      silent: false,
      prevScored: [eco, fast],
      prevSelectedRouteId: eco.route.id,
      prevInputsKey: 'trip-1',
      inputsKey: 'trip-1',
      scored: [fast, eco],
      keep: fast,
      at: AT,
    });
    expect(notice).toEqual({
      at: AT,
      kind: 'route-changed',
      message: `Traffic changed: "${fast.route.label}" is now the best route for your style.`,
    });
  });

  it('reports delay-changed when delay shifts by >= 120 s (including exact 120 s) and keeps existing notice below threshold', () => {
    const base: RouteCandidate = { ...SAMPLE_ECO_ROUTE, trafficDelayS: 60 };
    const exact120: RouteCandidate = { ...SAMPLE_ECO_ROUTE, trafficDelayS: 180 };
    const worse: RouteCandidate = { ...SAMPLE_ECO_ROUTE, trafficDelayS: 300 };
    const eased: RouteCandidate = { ...SAMPLE_ECO_ROUTE, trafficDelayS: 0 };
    const slight: RouteCandidate = { ...SAMPLE_ECO_ROUTE, trafficDelayS: 179 };

    expect(
      buildTrafficNotice({
        isRefresh: true,
        silent: false,
        prevScored: [scoredOf(base)],
        prevSelectedRouteId: base.id,
        prevInputsKey: 'trip-1',
        inputsKey: 'trip-1',
        scored: [scoredOf(exact120)],
        keep: scoredOf(exact120),
        at: AT,
      }),
    ).toEqual({
      at: AT,
      kind: 'delay-changed',
      message: `Traffic worsened: 2 min more delay on "${base.label}". Your drive plan was updated.`,
    });

    expect(
      buildTrafficNotice({
        isRefresh: true,
        silent: false,
        prevScored: [scoredOf(base)],
        prevSelectedRouteId: base.id,
        prevInputsKey: 'trip-1',
        inputsKey: 'trip-1',
        scored: [scoredOf(worse)],
        keep: scoredOf(worse),
        at: AT,
      }),
    ).toEqual({
      at: AT,
      kind: 'delay-changed',
      message: `Traffic worsened: 4 min more delay on "${base.label}". Your drive plan was updated.`,
    });

    expect(
      buildTrafficNotice({
        isRefresh: true,
        silent: false,
        prevScored: [scoredOf(worse)],
        prevSelectedRouteId: worse.id,
        prevInputsKey: 'trip-1',
        inputsKey: 'trip-1',
        scored: [scoredOf(eased)],
        keep: scoredOf(eased),
        at: AT,
      }),
    ).toEqual({
      at: AT,
      kind: 'delay-changed',
      message: `Traffic eased: 5 min less delay on "${base.label}". Your drive plan was updated.`,
    });

    expect(
      buildTrafficNotice({
        isRefresh: true,
        silent: false,
        existingNotice: prevNotice,
        prevScored: [scoredOf(base)],
        prevSelectedRouteId: base.id,
        prevInputsKey: 'trip-1',
        inputsKey: 'trip-1',
        scored: [scoredOf(slight)],
        keep: scoredOf(slight),
        at: AT,
      }),
    ).toBe(prevNotice);
  });
});
