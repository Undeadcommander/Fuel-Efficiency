// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { EdgeTab } from './MapToggle';

afterEach(cleanup);

it('names the edge tab by what a press does', () => {
  const { rerender } = render(<EdgeTab side="left" open what="the plan" onToggle={() => undefined} />);
  expect(screen.getByRole('button', { name: 'Hide the plan' })).toHaveAttribute('aria-expanded', 'true');
  rerender(<EdgeTab side="left" open={false} what="the plan" onToggle={() => undefined} />);
  expect(screen.getByRole('button', { name: 'Show the plan' })).toHaveAttribute('aria-expanded', 'false');
});
