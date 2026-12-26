// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SAMPLE_ROUTE_RESPONSE } from '../shared/fixtures/routes';
import { CIVIC_2020 } from '../shared/fixtures/vehicles';
import { useAppStore } from '../state/store';
import { api } from '../api/client';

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
// Loaded, as they are once the bar was there for a moment.
const { BarDropdown, CarPanel, StyleSettings, TripPanel } = await import('../lazyScreens');
await Promise.all([BarDropdown, CarPanel, StyleSettings, TripPanel].map((part) => part.preload()));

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

it('offers only another car for one from the list', async () => {
  useAppStore.setState({ vehicle: { ...CIVIC_2020, selection: { ...CIVIC_2020.selection, source: 'epa' } } });
  render(<TopBar />);
  fireEvent.click(item(/^Car/));
  fireEvent.click(await screen.findByRole('button', { name: 'Change car' }));
  expect(screen.getByRole('button', { name: 'pick another' })).toBeInTheDocument();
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
  expect(item(/^Now/)).toHaveAttribute('aria-pressed', 'true');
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

it('closes what is open when the bar changes to its other form, and back', async () => {
  const lists = new Set<() => void>();
  let phone = false;
  vi.stubGlobal('matchMedia', (q: string) => ({ get matches() { return phone && q.includes('max-width: 860px'); }, media: q, addEventListener: (_: string, f: () => void) => lists.add(f), removeEventListener: (_: string, f: () => void) => lists.delete(f) }));
  const resize = (to: boolean) => act(() => { phone = to; lists.forEach((f) => f()); });
  render(<TopBar />);
  fireEvent.click(item(/^Trip/));
  expect(await screen.findByRole('heading', { name: 'Your trip' })).toBeInTheDocument();
  resize(true);
  resize(false);
  expect(item(/^Trip/)).toHaveAttribute('aria-expanded', 'false');
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Your trip' })).toBeNull());
});

it('leaves at a picked time with one tap: it closes, and the plan on screen updates', async () => {
  render(<TopBar />);
  const leaving = item(/^Leaving/);
  fireEvent.click(leaving);
  fireEvent.click(await screen.findByRole('button', { name: /^In 1 hour/ }));
  const { departAt } = useAppStore.getState();
  expect(Date.parse(departAt!) - Date.now()).toBeGreaterThan(55 * 60_000);
  expect(planRoutes).toHaveBeenCalledTimes(1);
  expect(leaving).toHaveAttribute('aria-expanded', 'false');
  expect(leaving).toHaveFocus();
  expect(leaving).not.toHaveTextContent('Now');
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'When you leave' })).toBeNull());
});

it.each(['loading', 'error'] as const)('starts the first plan over with a new time while it is %s', async (status) => {
  useAppStore.setState({ routes: { status, scored: [], userSelected: false } });
  render(<TopBar />);
  fireEvent.click(item(/^Leaving/));
  fireEvent.click(await screen.findByRole('button', { name: /^In 1 hour/ }));
  expect(planRoutes).toHaveBeenCalledTimes(1);
});

it('waits for the time zone at the start before it offers times on the clock', async () => {
  let answer: (r: { timeZone: string; lat: number; lng: number }) => void = () => undefined;
  const lookup = vi.spyOn(api, 'timeZone').mockReturnValue(new Promise((r) => (answer = r)));
  render(<TopBar />);
  fireEvent.click(item(/^Leaving/));
  const morning = await screen.findByRole('button', { name: /^Tomorrow morning/ });
  expect(morning).toBeDisabled();
  expect(item(/^In 1 hour/)).toBeEnabled();
  expect(screen.getByText('Local time at your start.')).toBeInTheDocument(); // its line is there from the start
  await act(async () => answer({ timeZone: 'Pacific/Honolulu', lat: 0, lng: 0 }));
  fireEvent.click(item(/^Tomorrow morning/));
  expect(useAppStore.getState().departAt).toMatch(/T18:00/); // 8 AM in Hawaii
  lookup.mockRestore();
});

it('renews the times instead of leaving in the past', async () => {
  render(<TopBar />);
  fireEvent.click(item(/^Leaving/));
  const soon = await screen.findByRole('button', { name: /^In 30 minutes/ });
  const later = Date.now() + 2 * 3600_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
  const RealDate = Date;
  vi.stubGlobal('Date', class extends RealDate { constructor(...a: [] | [string | number | Date]) { if (a.length) super(...(a as [string])); else super(later); } });
  fireEvent.click(soon);
  expect(useAppStore.getState().departAt).toBeUndefined();
  fireEvent.click(item(/^In 30 minutes/));
  expect(Date.parse(useAppStore.getState().departAt!)).toBeGreaterThan(later);
  clock.mockRestore();
});

it('only keeps the time when no plan is on screen', async () => {
  useAppStore.setState({ step: 'vehicle' });
  render(<TopBar />);
  fireEvent.click(item(/^Leaving/));
  const morning = await screen.findByRole('button', { name: /^Tomorrow morning/ });
  await waitFor(() => expect(morning).toBeEnabled());
  fireEvent.click(morning);
  expect(useAppStore.getState().departAt).toBeTruthy();
  expect(planRoutes).not.toHaveBeenCalled();
});

it('uses a typed time only once it is confirmed, and never one in the past', async () => {
  render(<TopBar />);
  fireEvent.click(item(/^Leaving/));
  const input = await screen.findByLabelText('Departure date and time');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Leave then', hidden: true })).toBeEnabled());
  fireEvent.change(input, { target: { value: '2020-01-01T08:00' } });
  expect(useAppStore.getState().departAt).toBeUndefined();
  fireEvent.submit(input.closest('form')!);
  expect(screen.getByText(/That time has passed/)).toBeInTheDocument();
  expect(planRoutes).not.toHaveBeenCalled();
  const next = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 11) + '09:30';
  fireEvent.change(input, { target: { value: next } });
  fireEvent.submit(input.closest('form')!);
  expect(new Date(useAppStore.getState().departAt!).getMinutes()).toBe(30);
  expect(planRoutes).toHaveBeenCalledTimes(1);
});

it('has the style on a gauge that never takes the keyboard, and a slider that does', () => {
  const { container } = render(<TopBar />);
  fireEvent.click(item(/^Style/));
  const gauge = container.querySelector('.style-gauge')!;
  expect(gauge).toHaveAttribute('aria-hidden', 'true');
  expect(gauge).not.toHaveAttribute('tabindex');
  expect(screen.getByRole('slider', { name: /^Driving style/ })).toHaveAttribute('tabindex', '0');
});
