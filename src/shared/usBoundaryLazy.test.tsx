// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { knownOutsideUs, useUsBoundary } from './usBoundaryLazy';

const NEWARK = { lat: 39.6837, lng: -75.7497 };
const TORONTO = { lat: 43.65, lng: -79.38 };
function Probe({ needed }: { needed: boolean }) {
  return <p>{`${useUsBoundary(needed)} ${knownOutsideUs(TORONTO)} ${knownOutsideUs(NEWARK)}`}</p>;
}
afterEach(cleanup);

it('calls no place outside until the border is loaded, then says so on its own', async () => {
  const { rerender } = render(<Probe needed={false} />);
  expect(screen.getByText('loading false false')).toBeInTheDocument();
  rerender(<Probe needed />);
  expect(await screen.findByText('ready true false')).toBeInTheDocument();
});
