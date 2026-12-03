import { describe, expect, it } from 'vitest';
import { placeFromDescription } from './text';

describe('placeFromDescription', () => {
  it.each([
    ['Slow traffic near Edgewood Rd', 'Edgewood Rd'],
    ['Queuing traffic expected on US-101 +4 min', 'US-101'],
    ['Stationary traffic expected on I-280 N + 12 min', 'I-280 N'],
    ['Slow traffic (simulated) on El Camino Real', 'El Camino Real'],
    ['Crash near Test Rd.', 'Test Rd'],
  ])('%s -> %s', (desc, place) => {
    expect(placeFromDescription(desc)).toBe(place);
  });

  it('returns undefined when there is no place', () => {
    expect(placeFromDescription('Queuing traffic expected +4 min')).toBeUndefined();
    expect(placeFromDescription(undefined)).toBeUndefined();
  });
});
