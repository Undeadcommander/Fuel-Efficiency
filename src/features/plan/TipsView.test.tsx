// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CoachTip } from '../../shared/types';
import { TipsView } from './TipsView';

afterEach(cleanup);

const placed = Array.from({ length: 9 }, (_, i) => ({
  tip: { id: `t${i + 1}`, title: `Tip ${i + 1}`, body: 'Do it.', category: 'cruise', impact: 'low' } as unknown as CoachTip,
  spans: [],
  where: 'mile 1',
}));
const show = (selectedId?: string) =>
  render(<TipsView placed={placed} total={12} carName="Civic" selectedId={selectedId} onSelect={vi.fn()} onAll={vi.fn()} />);
const tips = () => screen.getAllByRole('button').filter((b) => b.classList.contains('plan-tip'));

it('lists the six tips that matter most', () => {
  show();
  expect(tips()).toHaveLength(6);
  expect(screen.getByText('Six of your 12 tips matter most on this road.')).toBeInTheDocument();
});

it('also lists the tip it was opened for, so it can be read and switched off', () => {
  show('t8');
  expect(tips()).toHaveLength(7);
  expect(screen.getByRole('button', { name: /^Tip 8/ })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByText('Six of your 12 tips matter most on this road.')).toBeInTheDocument();
});
