// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { useAppStore } from '../state/store';

vi.mock('../features/account/AccountMenu', () => ({ AccountControl: () => null }));
vi.mock('../features/route/RoutePlanner', () => ({ RoutePlanner: () => <h1>Start</h1> }));
vi.mock('../features/route/useLocationGate', () => ({ useLocationGate: () => ({ location: { status: 'unknown' }, locate: async () => undefined }) }));

vi.mock('../features/vehicle/CarChooser', async (original) => ({
  ...(await original<typeof import('../features/vehicle/CarChooser')>()),
  CarChooser: ({ vehicle, onPick }: { vehicle: typeof CIVIC_2020; onPick: (v: typeof CIVIC_2020) => void }) => (
    <button type="button" onClick={() => onPick({ ...vehicle, id: 'other', selection: { ...vehicle.selection, model: 'Accord' } })}>
      pick another
    </button>
  ),
}));

const { TopBar } = await import('./TopBar');

const planRoutes = vi.fn(async () => undefined);
const step = () => useAppStore.getState().step;
const item = (name: RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  planRoutes.mockClear();
  useAppStore.setState({
    step: 'plan',
    vehicle: CIVIC_2020,
    fixedPath: undefined,
    departAt: undefined,
    planRoutes,
    waypoints: [
      { id: 'a', kind: 'start', label: 'Palo Alto, CA', lat: 37.4419, lng: -122.143 },
      { id: 'b', kind: 'end', label: 'San Mateo, CA', lat: 37.5507, lng: -122.3138 },
    ],
    routes: { status: 'ready', scored: [], userSelected: false, response: SAMPLE_ROUTE_RESPONSE, inputsKey: 'another trip' },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('opens the trip in a dropdown, on the same screen, and plans from there', async () => {
  render(<TopBar />);
  const trip = item(/^Trip/);
  expect(trip).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trip);
  expect(await screen.findByRole('heading', { name: 'Your trip' })).toBeInTheDocument();
  expect(trip).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('combobox', { name: /destination/i })).toHaveValue('San Mateo, CA');
  expect(step()).toBe('plan');
  fireEvent.click(item(/Update my drive/));
  expect(planRoutes).toHaveBeenCalledTimes(1);
  expect(step()).toBe('plan');
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Your trip' })).toBeNull());
});

it('shows the car in a dropdown and changes it there, without leaving the screen', async () => {
  render(<TopBar />);
  const car = item(/^Car/);
  fireEvent.click(car);
  expect(await screen.findByRole('heading', { name: /^2020 Honda Civic/ })).toBeInTheDocument();
  expect(car).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText(/ city$/)).toBeInTheDocument();
  fireEvent.click(item(/^Change car/));
  fireEvent.click(item(/^pick another/));
  expect(useAppStore.getState().vehicle?.selection.model).toBe('Accord');
  expect(step()).toBe('plan');
  await waitFor(() => expect(screen.queryByRole('heading', { name: /^2020 Honda/ })).toBeNull());
});

it('corrects a car entered by hand from the dropdown', async () => {
  render(<TopBar />);
  fireEvent.click(item(/^Car/));
  fireEvent.click(await screen.findByRole('button', { name: 'Update your car' }));
  expect(screen.getByLabelText(/^Model/)).toHaveValue('Civic');
  fireEvent.change(screen.getByLabelText('Combined MPG'), { target: { value: '40' } });
  fireEvent.click(item(/^Save changes/));
  expect(useAppStore.getState().vehicle?.buildInput?.manual?.combinedMpg).toBe(40);
  expect(step()).toBe('plan');
  await waitFor(() => expect(screen.queryByRole('heading', { name: /^2020 Honda/ })).toBeNull());
});

it('goes straight to the chooser for a car from the list', async () => {
  useAppStore.setState({ vehicle: { ...CIVIC_2020, selection: { ...CIVIC_2020.selection, source: 'epa' } } });
  render(<TopBar />);
  fireEvent.click(item(/^Car/));
  expect(await screen.findByRole('button', { name: 'pick another' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Update your car' })).toBeNull();
});

it('keeps the style button as wide as its longest name', () => {
  render(<TopBar />);
  const style = item(/^Style/);
  expect(style.querySelector('.tb-item-room')).toHaveTextContent(/Hypermiler.*Exhilarating/);
  expect(style).toHaveAccessibleName(/^Style\s*(Hypermiler|Eco|Balanced|Spirited|Exhilarating)$/);
});

it('goes full screen from the dropdown', async () => {
  render(<TopBar />);
  fireEvent.click(item(/^Trip/));
  fireEvent.click(await screen.findByRole('button', { name: 'Full screen' }));
  await waitFor(() => expect(step()).toBe('route'));
  expect(screen.queryByRole('heading', { name: 'Your trip' })).toBeNull();
});

it('shows only the time under Leaving, and Escape gives focus back to the button', async () => {
  render(<TopBar />);
  const leaving = item(/^Leaving/);
  fireEvent.click(leaving);
  expect(await screen.findByRole('heading', { name: 'When you leave' })).toBeInTheDocument();
  expect(screen.getByLabelText('Leave now')).toBeChecked();
  expect(screen.queryByRole('combobox')).toBeNull();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(leaving).toHaveFocus();
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'When you leave' })).toBeNull());
});

it('opens the plan when the trip is planned from another screen', async () => {
  useAppStore.setState({ step: 'vehicle' });
  render(<TopBar />);
  fireEvent.click(item(/^Trip/));
  fireEvent.click(await screen.findByRole('button', { name: 'Update my drive' }));
  expect(step()).toBe('plan');
  expect(planRoutes).toHaveBeenCalled();
});

it('unfolds the trip inside the menu sheet on phones', async () => {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width: 860px'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined }));
  render(<TopBar />);
  fireEvent.click(item(/^Palo Alto to San Mateo/));
  const trip = item(/^Trip/);
  fireEvent.click(trip);
  const panel = document.getElementById(trip.getAttribute('aria-controls')!)!;
  expect(await within(panel).findByRole('button', { name: 'Full screen' })).toBeInTheDocument();
  act(() => fireEvent.click(trip));
  expect(trip).toHaveAttribute('aria-expanded', 'false');
});
