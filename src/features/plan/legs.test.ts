import { describe, expect, it } from 'vitest';
import type { SpeedProfilePoint } from '../../shared/types';
import { buildLegs } from './legs';

const MPH = 0.44704;
/** One point every 100 m; `shape` gives the posted limit (mph) and height (m) at each km. */
function profile(km: number, shape: (km: number) => { mph: number; el?: number }): SpeedProfilePoint[] {
  return Array.from({ length: km * 10 + 1 }, (_, i) => {
    const { mph, el } = shape(i / 10);
    return { distanceM: i * 100, speedMs: mph * MPH, limitMs: mph * MPH, elevationM: el, mode: 'cruise' };
  });
}

describe('buildLegs', () => {
  it('names the town ends, the climb and the way down', () => {
    const p = profile(30, (km) => ({
      mph: km < 2 || km >= 28 ? 25 : 60,
      el: km < 2 ? 100 : km < 14 ? 100 + (km - 2) * 35 : km < 28 ? 520 - (km - 14) * 35 : 30,
    }));
    const legs = buildLegs(p, [], { from: 'Los Gatos', to: 'Santa Cruz' });
    expect(legs.map((l) => l.name)).toEqual(['Out of Los Gatos', 'Climb to 1,710 ft', 'Down to 100 ft', 'Into Santa Cruz']);
    expect(legs[0].detail).toBe('1.2 mi, 25 mph');
    expect(legs[0].startM).toBe(0);
    expect(legs[3].endM).toBe(Infinity);
    for (let i = 1; i < legs.length; i++) expect(legs[i].startM).toBe(legs[i - 1].endM);
  });

  it('names a level stretch by the street it mostly follows', () => {
    const legs = buildLegs(
      profile(10, () => ({ mph: 65, el: 20 })),
      [
        { distanceM: 0, type: 'depart', instruction: '', street: 'Main St', likelyStop: false },
        { distanceM: 400, type: 'turn-left', instruction: '', street: 'I-280', likelyStop: false },
      ],
    );
    expect(legs.map((l) => l.name)).toEqual(['Along I-280']);
  });

  it('keeps a long, choppy route to a handful of stretches and copes with no heights', () => {
    const legs = buildLegs(profile(200, (km) => ({ mph: Math.floor(km / 3) % 2 ? 30 : 60 })));
    expect(legs.length).toBeGreaterThan(1);
    expect(legs.length).toBeLessThanOrEqual(16);
    expect(buildLegs([])).toEqual([]);
  });
});
