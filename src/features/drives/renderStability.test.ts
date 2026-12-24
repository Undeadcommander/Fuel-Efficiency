// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useSameItems } from './renderStability';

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
