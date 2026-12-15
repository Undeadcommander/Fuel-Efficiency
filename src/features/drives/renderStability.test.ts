// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useFrozenWhile, useSameItems } from './renderStability';

describe('useSameItems', () => {
  it('keeps the previous array while the items are the same, and switches when they change', () => {
    const a = { id: 'a' };
    const b = { id: 'b' };
    const first = [a, b];
    const { result, rerender } = renderHook(({ items }) => useSameItems(items), { initialProps: { items: first } });
    rerender({ items: [a, b] });
    expect(result.current).toBe(first);
    const swapped = [b, a];
    rerender({ items: swapped });
    expect(result.current).toBe(swapped);
  });
});

describe('useFrozenWhile', () => {
  it('holds the last unfrozen value while frozen, then follows again', () => {
    const { result, rerender } = renderHook(({ frozen, v }) => useFrozenWhile(frozen, v), { initialProps: { frozen: false, v: 1 } });
    rerender({ frozen: true, v: 2 });
    expect(result.current).toBe(1);
    rerender({ frozen: false, v: 3 });
    expect(result.current).toBe(3);
  });
});
