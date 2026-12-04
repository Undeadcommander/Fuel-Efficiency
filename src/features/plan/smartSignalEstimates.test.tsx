// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SIGNAL_SETTINGS, signalKey } from '../../shared/signals';
import { SAMPLE_ECO_ROUTE } from '../../shared/fixtures/routes';
import { CIVIC_2020 } from '../../shared/fixtures/vehicles';
import { DEFAULT_STYLE } from '../../shared/style';
import type { DrivePlan, DrivingCue, ManeuverType, RouteCandidate, ScoredRoute, SignalEstimate, TrafficControl } from '../../shared/types';
import { useAppStore } from '../../state/store';
import { CueSheet } from './CueSheet';
import { CueTimeline } from './CueTimeline';
import { PlanKpis } from './PlanKpis';
import { SignalSettingsPanel } from './SignalSettingsPanel';

const initialStore = useAppStore.getState();

const BASIS = ['minor street onto a major road', 'PM peak'];

const MAPILLARY_ESTIMATE: SignalEstimate = { redChance: 0.7, waitS: 38, basis: BASIS, sources: ['mapillary'] };
const CITY_RULE_ESTIMATE: SignalEstimate = { redChance: 0.7, waitS: 38, basis: ['NYC no turn on red'], sources: ['city-rule'] };
const OSM_ESTIMATE: SignalEstimate = { redChance: 0.55, waitS: 25, basis: ['busy arterial'], sources: ['osm'] };

const ALMA_TITLE = 'Ease off for Alma St light';
const ECR_TITLE = 'Turn right at El Camino Real light';
const SAND_HILL_TITLE = 'Turn left at Sand Hill light';

/** Eco sample route with per-light estimates: Alma (straight), El Camino (right turn), Sand Hill (left turn). */
function makeRoute(opts: { rightTurnType?: ManeuverType; rightTurnOffsetM?: number } = {}): RouteCandidate {
  const { rightTurnType = 'turn-right', rightTurnOffsetM = 0 } = opts;
  const trafficControls = SAMPLE_ECO_ROUTE.trafficControls!.map((c): TrafficControl => {
    if (c.kind !== 'signal') return c;
    if (c.crossStreet === 'Alma St') return { ...c, estimate: MAPILLARY_ESTIMATE, turnOnRed: 'prohibited' };
    if (c.crossStreet === 'El Camino Real' && c.distanceM === 1200) return { ...c, estimate: CITY_RULE_ESTIMATE, turnOnRed: 'prohibited' };
    if (c.crossStreet === 'Sand Hill Rd') return { ...c, estimate: OSM_ESTIMATE, turnOnRed: 'prohibited' };
    return c;
  });
  const maneuvers = SAMPLE_ECO_ROUTE.maneuvers.map((m) =>
    m.distanceM === 1200 ? { ...m, type: rightTurnType, distanceM: 1200 + rightTurnOffsetM } : m,
  );
  return { ...SAMPLE_ECO_ROUTE, trafficControls, maneuvers };
}

function control(route: RouteCandidate, crossStreet: string, distanceM?: number): TrafficControl {
  return route.trafficControls!.find((c) => c.crossStreet === crossStreet && (distanceM === undefined || c.distanceM === distanceM))!;
}

function lightCue(id: string, title: string, c: TrafficControl): DrivingCue {
  return {
    id,
    kind: 'brake',
    atDistanceM: c.distanceM,
    lat: c.lat,
    lng: c.lng,
    title,
    detail: 'Light ahead.',
    control: 'signal',
    controlKey: signalKey(c),
  };
}

function makeCues(route: RouteCandidate): DrivingCue[] {
  return [
    lightCue('cue-alma', ALMA_TITLE, control(route, 'Alma St')),
    lightCue('cue-ecr', ECR_TITLE, control(route, 'El Camino Real', 1200)),
    lightCue('cue-sand', SAND_HILL_TITLE, control(route, 'Sand Hill Rd')),
  ];
}

function makePlan(overrides: Partial<DrivePlan> = {}): DrivePlan {
  return {
    routeId: 'sample-eco',
    style: DEFAULT_STYLE,
    profile: [],
    cues: [],
    estimate: { liters: 2.2, mpg: 34, costUsd: 1.83, co2Kg: 5.2 },
    baselineEstimate: { liters: 2.8, mpg: 27, costUsd: 2.33, co2Kg: 6.6 },
    travelTimeS: 1200,
    summary: ['Following this plan: 34 MPG vs 27 typical.'],
    ...overrides,
  };
}

function setSmart(on: boolean) {
  act(() => useAppStore.getState().setSignalChances({ smartDefaults: on }));
}

function setStoreRoute(route: RouteCandidate) {
  useAppStore.setState({
    routes: { ...initialStore.routes, status: 'ready', scored: [{ route } as ScoredRoute], selectedRouteId: route.id },
  });
}

const chipName = (summary: string, title: string) => `${summary}: light settings for ${title}`;

beforeEach(() => {
  useAppStore.setState(initialStore, true);
  useAppStore.setState({ signals: { ...DEFAULT_SIGNAL_SETTINGS, overrides: {}, waitOverrides: {} } });
});

afterEach(() => cleanup());

describe('SignalSettingsPanel: smart defaults switch', () => {
  it('renders a labeled switch that is ON by default and toggles signals.smartDefaults in the store', () => {
    render(<SignalSettingsPanel />);
    const toggle = screen.getByRole('switch', { name: 'Estimate each light from road type and time of day' });
    expect(toggle).toBeChecked();
    expect(useAppStore.getState().signals.smartDefaults).toBe(true);

    fireEvent.click(toggle);
    expect(useAppStore.getState().signals.smartDefaults).toBe(false);
    expect(screen.getByRole('switch', { name: 'Estimate each light from road type and time of day' })).not.toBeChecked();

    fireEvent.click(toggle);
    expect(useAppStore.getState().signals.smartDefaults).toBe(true);
    expect(toggle).toBeChecked();
  });

  it('toggling does not disturb the other global values', () => {
    render(<SignalSettingsPanel />);
    fireEvent.click(screen.getByRole('switch', { name: /Estimate each light/ }));
    const s = useAppStore.getState().signals;
    expect(s.redChance).toBe(DEFAULT_SIGNAL_SETTINGS.redChance);
    expect(s.pedestrianRedChance).toBe(DEFAULT_SIGNAL_SETTINGS.pedestrianRedChance);
    expect(s.redWaitS).toBe(DEFAULT_SIGNAL_SETTINGS.redWaitS);
  });

  it('relabels the global controls and explains them when ON, and reverts when OFF', () => {
    render(<SignalSettingsPanel />);

    // ON: all three global controls say they are only a fallback.
    expect(screen.getAllByText(/\(default for lights without an estimate\)/)).toHaveLength(3);
    expect(screen.getByRole('slider', { name: /Lights are red when I arrive.*default for lights without an estimate/ })).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: /Typical wait at a red light.*default for lights without an estimate/ })).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: /Pedestrian crossing lights.*default for lights without an estimate/ })).toBeInTheDocument();
    expect(screen.getByText(/Each light uses an intersection estimate/)).toBeInTheDocument();
    expect(screen.getByText(/apply only to lights without an estimate/)).toBeInTheDocument();
    expect(screen.queryByText(/Using the global defaults below for every traffic light/)).toBeNull();

    // OFF: relabeling disappears, global-defaults explanation appears.
    fireEvent.click(screen.getByRole('switch', { name: /Estimate each light/ }));
    expect(screen.queryByText(/default for lights without an estimate/)).toBeNull();
    expect(screen.queryByText(/Each light uses an intersection estimate/)).toBeNull();
    expect(screen.getByText('Using the global defaults below for every traffic light unless overridden per light.')).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: /Lights are red when I arrive/ })).toBeInTheDocument();

    // And back ON.
    fireEvent.click(screen.getByRole('switch', { name: /Estimate each light/ }));
    expect(screen.getAllByText(/\(default for lights without an estimate\)/)).toHaveLength(3);
  });

  it.each([true, false])('keeps the override count and Reset button working with smartDefaults=%s', (smart) => {
    useAppStore.setState({
      signals: { ...DEFAULT_SIGNAL_SETTINGS, smartDefaults: smart, overrides: { '37.4450,-122.1500': 0.8 }, waitOverrides: { '37.4500,-122.1700': 60 } },
    });
    render(<SignalSettingsPanel />);
    expect(screen.getByText('2 per-light overrides')).toBeInTheDocument();
    const reset = screen.getByRole('button', { name: 'Reset per-light settings' });
    expect(reset).toBeEnabled();

    // Flipping the switch keeps the overrides and their count.
    fireEvent.click(screen.getByRole('switch', { name: /Estimate each light/ }));
    expect(useAppStore.getState().signals.smartDefaults).toBe(!smart);
    expect(screen.getByText('2 per-light overrides')).toBeInTheDocument();
    expect(reset).toBeEnabled();

    fireEvent.click(reset);
    expect(useAppStore.getState().signals.overrides).toEqual({});
    expect(useAppStore.getState().signals.waitOverrides).toEqual({});
    // Resetting overrides leaves the smartDefaults choice alone.
    expect(useAppStore.getState().signals.smartDefaults).toBe(!smart);
    expect(screen.getByText('No per-light overrides')).toBeInTheDocument();
    expect(reset).toBeDisabled();
  });
});

describe('CueTimeline / LightEditor: per-light estimates', () => {
  const route = makeRoute();
  const cues = makeCues(route);
  const almaKey = signalKey(control(route, 'Alma St'));

  function renderTimeline(r: RouteCandidate = route) {
    return render(<CueTimeline cues={makeCues(r)} vehicle={CIVIC_2020} onSelect={() => undefined} route={r} />);
  }

  it('shows the estimate on the chip ("Red ~70% · 38 s · est.") with an "estimated" accessible name', () => {
    renderTimeline();
    const chip = screen.getByRole('button', { name: chipName('Red ~70% · 38 s · estimated', ALMA_TITLE) });
    expect(chip).toHaveTextContent('Red ~70% · 38 s · est.');
    expect(chip.getAttribute('aria-label')).toContain('estimated');
    expect(chip).toHaveClass('is-estimated');
    expect(chip).not.toHaveClass('is-custom');

    // Sand Hill carries its own (different) estimate.
    const sand = screen.getByRole('button', { name: chipName('Red ~55% · 25 s · estimated', SAND_HILL_TITLE) });
    expect(sand).toHaveTextContent('Red ~55% · 25 s · est.');
  });

  it('falls back to the global defaults for every light when smartDefaults is OFF (no est., no basis, no Use estimate)', () => {
    useAppStore.setState({ signals: { ...DEFAULT_SIGNAL_SETTINGS, smartDefaults: false } });
    renderTimeline();
    const chip = screen.getByRole('button', { name: chipName('Red ~40% · 30 s', ALMA_TITLE) });
    expect(chip).toHaveTextContent('Red ~40% · 30 s');
    expect(chip).not.toHaveTextContent('est.');
    expect(chip.getAttribute('aria-label')).not.toContain('estimated');
    expect(chip).not.toHaveClass('is-estimated');

    fireEvent.click(chip);
    const editor = screen.getByRole('group', { name: `Edit light settings for ${ALMA_TITLE}` });
    expect(within(editor).queryByText(BASIS.join(' · '))).toBeNull();
    expect(within(editor).queryByText(/Sign data/)).toBeNull();
    expect(within(editor).queryByRole('button', { name: /Use estimate/ })).toBeNull();
    expect(within(editor).getByRole('button', { name: `Use default red chance for ${ALMA_TITLE}` })).toBeInTheDocument();
    expect(within(editor).getByRole('button', { name: `Use default wait for ${ALMA_TITLE}` })).toBeInTheDocument();
  });

  it('switches between estimate and defaults live when the setting is toggled', () => {
    renderTimeline();
    expect(screen.getByRole('button', { name: chipName('Red ~70% · 38 s · estimated', ALMA_TITLE) })).toBeInTheDocument();
    setSmart(false);
    expect(screen.getByRole('button', { name: chipName('Red ~40% · 30 s', ALMA_TITLE) })).toBeInTheDocument();
    setSmart(true);
    expect(screen.getByRole('button', { name: chipName('Red ~70% · 38 s · estimated', ALMA_TITLE) })).toBeInTheDocument();
  });

  it('shows the estimate values, basis and "Use estimate" (disabled) in the editor, and replaces estimate-only "Use default" buttons', () => {
    renderTimeline();
    fireEvent.click(screen.getByRole('button', { name: /light settings for Ease off for Alma St light/ }));
    const editor = screen.getByRole('group', { name: `Edit light settings for ${ALMA_TITLE}` });
    expect(within(editor).getByLabelText('Red chance (%)')).toHaveValue(70);
    expect(within(editor).getByLabelText('Wait at this light (s)')).toHaveValue(38);
    expect(within(editor).getByText(BASIS.join(' · '))).toBeInTheDocument();
    expect(within(editor).getByRole('button', { name: `Use estimate for ${ALMA_TITLE}` })).toBeDisabled();
    expect(within(editor).queryByRole('button', { name: /Use default/ })).toBeNull();
  });

  it('shows "Sign data © Mapillary" with a link and SVG mark only when sources include mapillary', () => {
    renderTimeline();
    fireEvent.click(screen.getByRole('button', { name: /light settings for Ease off for Alma St light/ }));
    const editor = screen.getByRole('group', { name: `Edit light settings for ${ALMA_TITLE}` });
    const credit = editor.querySelector('.light-editor-source')!;
    expect(credit).not.toBeNull();
    expect(credit.textContent).toMatch(/Sign data\s*©\s*Mapillary/);
    const link = within(editor).getByRole('link', { name: 'Mapillary' });
    expect(link).toHaveAttribute('href', 'https://www.mapillary.com');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.querySelector('svg')).not.toBeNull();
    // Alma has no city rule.
    expect(within(editor).queryByText('NYC rule')).toBeNull();
  });

  it('shows the "NYC rule" badge only when sources include city-rule (and no Mapillary credit then)', () => {
    renderTimeline();
    fireEvent.click(screen.getByRole('button', { name: /light settings for Turn right at El Camino Real light/ }));
    const editor = screen.getByRole('group', { name: `Edit light settings for ${ECR_TITLE}` });
    expect(within(editor).getByText('NYC rule')).toBeInTheDocument();
    expect(within(editor).getByText('NYC no turn on red')).toBeInTheDocument();
    expect(within(editor).queryByText(/Sign data/)).toBeNull();
    expect(within(editor).queryByRole('link', { name: 'Mapillary' })).toBeNull();
  });

  it('shows neither source credit for an OSM-only estimate', () => {
    renderTimeline();
    fireEvent.click(screen.getByRole('button', { name: /light settings for Turn left at Sand Hill light/ }));
    const editor = screen.getByRole('group', { name: `Edit light settings for ${SAND_HILL_TITLE}` });
    expect(within(editor).getByText('busy arterial')).toBeInTheDocument();
    expect(within(editor).queryByText(/Sign data/)).toBeNull();
    expect(within(editor).queryByText('NYC rule')).toBeNull();
  });

  it('replaces the estimate with custom values ("· custom") and "Use estimate" clears BOTH overrides', () => {
    renderTimeline();
    fireEvent.click(screen.getByRole('button', { name: /light settings for Ease off for Alma St light/ }));
    const editor = screen.getByRole('group', { name: `Edit light settings for ${ALMA_TITLE}` });

    const red = within(editor).getByLabelText('Red chance (%)');
    fireEvent.focus(red);
    fireEvent.change(red, { target: { value: '90' } });
    fireEvent.keyDown(red, { key: 'Enter' });
    expect(useAppStore.getState().signals.overrides[almaKey]).toBe(0.9);

    const wait = within(editor).getByLabelText('Wait at this light (s)');
    fireEvent.focus(wait);
    fireEvent.change(wait, { target: { value: '75' } });
    fireEvent.blur(wait);
    expect(useAppStore.getState().signals.waitOverrides[almaKey]).toBe(75);

    const custom = screen.getByRole('button', { name: chipName('Red 90% · 75 s · custom', ALMA_TITLE) });
    expect(custom).toHaveTextContent('Red 90% · 75 s · custom');
    expect(custom).toHaveClass('is-custom');
    expect(custom).not.toHaveTextContent('est.');
    expect(custom.getAttribute('aria-label')).not.toContain('estimated');

    const useEstimate = within(editor).getByRole('button', { name: `Use estimate for ${ALMA_TITLE}` });
    expect(useEstimate).toBeEnabled();
    fireEvent.click(useEstimate);

    expect(useAppStore.getState().signals.overrides[almaKey]).toBeUndefined();
    expect(useAppStore.getState().signals.waitOverrides[almaKey]).toBeUndefined();
    const back = screen.getByRole('button', { name: chipName('Red ~70% · 38 s · estimated', ALMA_TITLE) });
    expect(back).toHaveTextContent('Red ~70% · 38 s · est.');
    expect(back).not.toHaveClass('is-custom');
    expect(within(editor).getByRole('button', { name: `Use estimate for ${ALMA_TITLE}` })).toBeDisabled();
    expect(red).toHaveFocus();
  });

  it('"Use estimate" clears a single override when only one is set', () => {
    useAppStore.setState({ signals: { ...DEFAULT_SIGNAL_SETTINGS, overrides: { [almaKey]: 0.2 }, waitOverrides: {} } });
    renderTimeline();
    // Custom red chance, estimated wait: both are marked.
    const chip = screen.getByRole('button', { name: chipName('Red 20% · 38 s · partly estimated · custom', ALMA_TITLE) });
    expect(chip).toHaveTextContent('Red 20% · 38 s · est. · custom');
    fireEvent.click(chip);
    fireEvent.click(screen.getByRole('button', { name: `Use estimate for ${ALMA_TITLE}` }));
    expect(useAppStore.getState().signals.overrides[almaKey]).toBeUndefined();
    expect(screen.getByRole('button', { name: chipName('Red ~70% · 38 s · estimated', ALMA_TITLE) })).toBeInTheDocument();
  });

  it('keeps a wait-only override on top of the estimated red chance', () => {
    useAppStore.setState({ signals: { ...DEFAULT_SIGNAL_SETTINGS, overrides: {}, waitOverrides: { [almaKey]: 90 } } });
    renderTimeline();
    expect(screen.getByRole('button', { name: chipName('Red ~70% · 90 s · partly estimated · custom', ALMA_TITLE) })).toBeInTheDocument();
  });

  describe('"No turn on red"', () => {
    const ntorBadges = () => screen.queryAllByText('No turn on red');

    it('shows the badge only for the prohibited light where the route turns right', () => {
      renderTimeline();
      // Alma: straight; Sand Hill: left turn; only El Camino turns right.
      expect(ntorBadges()).toHaveLength(1);
      const row = screen.getByRole('button', { name: /light settings for Turn right at El Camino Real light/ }).closest('.cue-light-row')!;
      expect(within(row as HTMLElement).getByText('No turn on red')).toHaveClass('badge', 'warn');
      for (const title of [ALMA_TITLE, SAND_HILL_TITLE]) {
        const other = screen.getByRole('button', { name: new RegExp(`light settings for ${title}`) }).closest('.cue-light-row')!;
        expect(within(other as HTMLElement).queryByText('No turn on red')).toBeNull();
      }
    });

    it('is not duplicated inside the open editor (the chip row owns it)', () => {
      renderTimeline();
      fireEvent.click(screen.getByRole('button', { name: /light settings for Turn right at El Camino Real light/ }));
      expect(ntorBadges()).toHaveLength(1);
    });

    it.each<ManeuverType>(['turn-right', 'sharp-right'])('shows it for a %s maneuver', (type) => {
      renderTimeline(makeRoute({ rightTurnType: type }));
      expect(ntorBadges()).toHaveLength(1);
    });

    it.each<ManeuverType>(['straight', 'turn-left', 'sharp-left', 'keep-right', 'merge'])('does not show it when the maneuver is %s', (type) => {
      renderTimeline(makeRoute({ rightTurnType: type }));
      expect(ntorBadges()).toHaveLength(0);
    });

    it('uses a 90 m window around the light', () => {
      const { unmount } = renderTimeline(makeRoute({ rightTurnOffsetM: 80 }));
      expect(ntorBadges()).toHaveLength(1);
      unmount();
      renderTimeline(makeRoute({ rightTurnOffsetM: 150 }));
      expect(ntorBadges()).toHaveLength(0);
    });

    it('does not show it for a right turn at a light that allows turn on red', () => {
      const r = makeRoute();
      const allowed = {
        ...r,
        trafficControls: r.trafficControls!.map((c) => (c.crossStreet === 'El Camino Real' && c.distanceM === 1200 ? { ...c, turnOnRed: 'allowed' as const } : c)),
      };
      renderTimeline(allowed);
      expect(ntorBadges()).toHaveLength(0);
    });
  });

  it('reads the route from the store when no route prop is given', () => {
    setStoreRoute(route);
    render(<CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} />);
    expect(screen.getByRole('button', { name: chipName('Red ~70% · 38 s · estimated', ALMA_TITLE) })).toBeInTheDocument();
    expect(screen.getAllByText('No turn on red')).toHaveLength(1);
  });

  it('uses plain defaults for cues whose control has no estimate', () => {
    // Without a route at all there are no controls to read estimates from.
    render(<CueTimeline cues={cues} vehicle={CIVIC_2020} onSelect={() => undefined} />);
    expect(screen.getByRole('button', { name: chipName('Red ~40% · 30 s', ALMA_TITLE) })).toBeInTheDocument();
    expect(screen.queryByText('No turn on red')).toBeNull();
  });
});

describe('CueSheet: printed estimates', () => {
  const route = makeRoute();
  const cues = makeCues(route);
  const plan = makePlan({ cues });
  const scored = { route } as ScoredRoute;
  const rowText = () => [...document.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '');

  function renderSheet(signals = useAppStore.getState().signals) {
    return render(<CueSheet plan={plan} route={scored} vehicle={CIVIC_2020} levelName="Eco" signals={signals} />);
  }

  it('prints "· est." for estimated lights and "· No turn on red" only for the right-turn light', () => {
    renderSheet();
    const [alma, ecr, sand] = rowText();
    expect(alma).toContain('Red ~70% · 38 s · est.');
    expect(ecr).toContain('Red ~70% · 38 s · est.');
    expect(sand).toContain('Red ~55% · 25 s · est.');
    expect(alma).not.toContain('No turn on red');
    expect(ecr).toContain(' · No turn on red');
    expect(sand).not.toContain('No turn on red');
  });

  it('prints plain defaults without "· est." when smartDefaults is OFF', () => {
    renderSheet({ ...DEFAULT_SIGNAL_SETTINGS, smartDefaults: false });
    for (const text of rowText()) {
      expect(text).toContain('Red ~40% · 30 s');
      expect(text).not.toContain('est.');
    }
  });

  it('prints "(custom)" instead of "· est." for an overridden light', () => {
    const key = signalKey(control(route, 'Alma St'));
    renderSheet({ ...DEFAULT_SIGNAL_SETTINGS, overrides: { [key]: 0.9 }, waitOverrides: { [key]: 60 } });
    const [alma, ecr] = rowText();
    expect(alma).toContain('Red 90% · 60 s (custom)');
    expect(alma).not.toContain('est.');
    expect(ecr).toContain('· est.');
  });
});

describe('PlanKpis: estimate note', () => {
  const NOTE = 'Light timings estimated per intersection';
  const plan = makePlan();

  it('shows the note when smartDefaults is on and the selected route has estimated lights', () => {
    setStoreRoute(makeRoute());
    render(<PlanKpis plan={plan} vehicle={CIVIC_2020} />);
    expect(screen.getByText(NOTE)).toBeInTheDocument();
  });

  it('hides the note when smartDefaults is off', () => {
    setStoreRoute(makeRoute());
    render(<PlanKpis plan={plan} vehicle={CIVIC_2020} />);
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    setSmart(false);
    expect(screen.queryByText(NOTE)).toBeNull();
    setSmart(true);
    expect(screen.getByText(NOTE)).toBeInTheDocument();
  });

  it('hides the note when the route has no estimated lights', () => {
    setStoreRoute(SAMPLE_ECO_ROUTE);
    render(<PlanKpis plan={plan} vehicle={CIVIC_2020} />);
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('ignores estimates on non-light controls', () => {
    const odd: RouteCandidate = {
      ...SAMPLE_ECO_ROUTE,
      trafficControls: SAMPLE_ECO_ROUTE.trafficControls!.map((c) => (c.kind === 'stop-sign' ? { ...c, estimate: MAPILLARY_ESTIMATE } : c)),
    };
    setStoreRoute(odd);
    render(<PlanKpis plan={plan} vehicle={CIVIC_2020} />);
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('follows the plan\'s route id rather than another selected route', () => {
    const other: RouteCandidate = { ...SAMPLE_ECO_ROUTE, id: 'other' };
    useAppStore.setState({
      routes: { ...initialStore.routes, status: 'ready', scored: [{ route: makeRoute() }, { route: other }] as ScoredRoute[], selectedRouteId: 'other' },
      plan: plan,
    });
    render(<PlanKpis plan={plan} vehicle={CIVIC_2020} />);
    expect(screen.getByText(NOTE)).toBeInTheDocument();
  });

  it('accepts explicit prop overrides', () => {
    const { rerender } = render(<PlanKpis plan={plan} vehicle={CIVIC_2020} smartDefaults hasEstimatedLights />);
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    rerender(<PlanKpis plan={plan} vehicle={CIVIC_2020} smartDefaults={false} hasEstimatedLights />);
    expect(screen.queryByText(NOTE)).toBeNull();
    rerender(<PlanKpis plan={plan} vehicle={CIVIC_2020} smartDefaults hasEstimatedLights={false} />);
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
