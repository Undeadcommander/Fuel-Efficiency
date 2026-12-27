// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ScoredRoute } from '../../shared/types';
import { BetterRoute, betterRouteText } from './BetterRoute';

const route = (timeS: number, costUsd: number, funScore = 50) => ({ timeS, funScore, fuel: { costUsd }, route: { id: 'b', label: 'Via I-95' } }) as unknown as ScoredRoute;

it('says what the other route brings and what it costs', () => {
  const shown = route(6000, 5);
  expect(betterRouteText(shown, route(5760, 5))).toEqual({ title: 'Faster route: saves 4 min' });
  expect(betterRouteText(shown, route(5760, 4.5))).toEqual({ title: 'Faster route: saves 4 min and $0.50' });
  expect(betterRouteText(shown, route(5760, 5.5))).toEqual({ title: 'Faster route: saves 4 min', but: 'costs $0.50 more' });
  expect(betterRouteText(shown, route(6300, 4.2))).toEqual({ title: 'Cheaper route: saves $0.80', but: 'takes 5 min longer' });
  expect(betterRouteText(shown, route(6720, 4.89))).toBeUndefined(); // 11 cents for 12 minutes
  expect(betterRouteText(shown, route(6300, 6, 80))).toEqual({ title: 'More fun route', but: 'takes 5 min longer and costs $1.00 more' });
  expect(betterRouteText(shown, route(5990, 4.98, 51))).toBeUndefined();
});

it('switches only when asked', () => {
  const onSwitch = vi.fn();
  render(<BetterRoute shown={route(6000, 5)} better={route(5760, 5)} onSwitch={onSwitch} />);
  expect(onSwitch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
  expect(onSwitch).toHaveBeenCalledWith('b');
});
