import { describe, expect, it } from 'vitest';
import { TERRARIUM_ELEV_OFFSET_M, type DecodedTerrariumTile } from '../../shared/terrariumPng';
import { reliefExaggeration, shadeRelief, tilePixelM } from './relief';

const N = 8;
const tile = (elevM: (x: number, y: number) => number): DecodedTerrariumTile => ({
  width: N,
  height: N,
  elevDm: Uint16Array.from({ length: N * N }, (_, i) => (elevM(i % N, Math.floor(i / N)) + TERRARIUM_ELEV_OFFSET_M) * 10),
});
const pixel = (p: Uint8ClampedArray, x = 4, y = 4) => [...p.subarray((y * N + x) * 4, (y * N + x) * 4 + 4)];
const brightness = ([r, g, b]: number[]) => r + g + b;

describe('shadeRelief', () => {
  it('leaves flat land and the sea floor clear', () => {
    expect([...shadeRelief(tile(() => 900), 30, 1.25, false)].every((v) => v === 0)).toBe(true);
    expect([...shadeRelief(tile((x, y) => -400 + 20 * x + 5 * y), 30, 1.25, false)].every((v) => v === 0)).toBe(true);
  });

  it('lights slopes that face northwest and shades the ones that face southeast, in both themes', () => {
    for (const dark of [false, true]) {
      const lit = pixel(shadeRelief(tile((x, y) => 100 + 10 * (x + y)), 30, 1.25, dark)); // rises to the southeast
      const shaded = pixel(shadeRelief(tile((x, y) => 400 - 10 * (x + y)), 30, 1.25, dark));
      expect(lit[3]).toBeGreaterThan(0);
      expect(shaded[3]).toBeGreaterThan(0);
      expect(brightness(lit)).toBeGreaterThan(brightness(shaded));
    }
  });

  it('never hides the map, even on a cliff', () => {
    for (const dark of [false, true]) {
      const p = shadeRelief(tile((x) => (x < 4 ? 3000 : 0)), 5, 6, dark);
      for (let i = 3; i < p.length; i += 4) expect(p[i]).toBeLessThanOrEqual(0.46 * 255 + 1);
    }
  });

  it('has the same strength on a steady slope at the tile edge as in the middle (no seams)', () => {
    const p = shadeRelief(tile((x, y) => 400 - 10 * (x + y)), 30, 1.25, false);
    expect(pixel(p, 0, 0)).toEqual(pixel(p));
    expect(pixel(p, N - 1, N - 1)).toEqual(pixel(p));
  });
});

describe('tile scale', () => {
  it('knows how much ground a pixel covers', () => {
    expect(tilePixelM(0, 0)).toBeCloseTo(156_543, -1);
    expect(tilePixelM(12, 1583)).toBeGreaterThan(29);
    expect(tilePixelM(12, 1583)).toBeLessThan(32);
  });

  it('exaggerates more the further out the map is', () => {
    expect(reliefExaggeration(12)).toBe(1.25);
    expect(reliefExaggeration(8)).toBeGreaterThan(reliefExaggeration(10));
  });
});
