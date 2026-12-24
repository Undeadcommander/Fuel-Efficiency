// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { carTraits } from '../../../engine/drives/carTraits';
import { roadMetrics } from '../../../engine/drives/fitModel';
import { bestTimes, riskTimeline } from '../../../engine/drives/safety/risk';
import { syntheticWeather, type HourSpec } from '../../../engine/drives/safety/testUtils';
import { tireAssumption } from '../../../engine/drives/safety/tires';
import { HOUR_MS } from '../../../engine/drives/safety/weather';
import { PRESET_SAFETY_WEIGHTS } from '../../../engine/drives/safety/weights';
import { SAMPLE_DRIVE_CENTER, SAMPLE_TWISTY_DRIVE } from '../../../shared/fixtures/drives';
import { MX5_2020 } from '../../../shared/fixtures/vehicles';
import type { DriveConditionsResponse } from '../../../shared/types';
import { ConditionsPanel } from './ConditionsPanel';
import { BestTime, NowBadge, RiskBreakdown } from './DriveRisk';
import type { DriveRiskView } from './useDriveRisks';

const NOW = Date.parse('2026-06-20T17:00:00Z'); // 10 AM PDT
const drive = SAMPLE_TWISTY_DRIVE;

const traffic: DriveConditionsResponse = {
  trafficSource: 'tomtom-live',
  fetchedAt: new Date(NOW).toISOString(),
  hourStart: new Date(NOW).toISOString(),
  busyness: { [drive.id]: Array(49).fill(0.1) },
  traffic: [{ driveId: drive.id, closed: false }],
  incidents: [],
  warnings: [],
};

function view(spec?: (t: number) => HourSpec, opts: { weather?: boolean } = {}) {
  const weather = opts.weather === false ? undefined : syntheticWeather(SAMPLE_DRIVE_CENTER, NOW - 48 * HOUR_MS, 100, spec);
  const subject = { drive, metrics: roadMetrics(drive), car: carTraits(MX5_2020), tires: tireAssumption(MX5_2020), exhilaration: 50, timeS: 3600 };
  const timeline = riskTimeline(subject, { weather, alerts: [], traffic, now: NOW }, PRESET_SAFETY_WEIGHTS.balanced);
  const v: DriveRiskView = { driveId: drive.id, timeline, best: bestTimes(timeline, 'America/Los_Angeles'), timeS: 3600 };
  return { v, weather };
}

afterEach(cleanup);

describe('ConditionsPanel', () => {
  const ready = <T,>(data: T) => ({ status: 'ready' as const, data, at: NOW });

  it('says now is fine, shows the strip and lets you inspect an hour', () => {
    const { v, weather } = view();
    render(
      <ConditionsPanel
        drive={drive}
        view={v}
        now={NOW}
        timeZone="America/Los_Angeles"
        weather={ready(weather!)}
        alerts={ready({ points: [], byPoint: [] })}
        traffic={ready(traffic)}
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByText(/Right now: Good to go/)).toBeInTheDocument();
    expect(screen.getByText(/Safest today:/)).toBeInTheDocument();
    const strip = screen.getByRole('group', { name: /Risk by start time/ });
    const cells = within(strip).getAllByRole('button');
    expect(cells.length).toBe(v.timeline.length);
    expect(cells[0]).toHaveAccessibleName(/^Now: risk \d+, Low/);
    // What a phone shows in each column.
    expect(cells[0]).toHaveTextContent(new RegExp(`^Now${v.timeline[0].score}$`));
    expect(cells[1].textContent).toMatch(/^\d+ [AP]M\d+$/);
    fireEvent.click(cells[3]);
    expect(cells[3]).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('table', { name: 'How the risk score is built' })).toBeInTheDocument();
    expect(screen.getByText(/The forecast models agree/)).toBeInTheDocument();
    expect(screen.getByText(/live TomTom incidents/)).toBeInTheDocument();
  });

  it('flags a storm now and points to a later window', () => {
    const { v, weather } = view((t) => (t < NOW + 3 * HOUR_MS ? { condition: 'thunder', precipMm: 5 } : {}));
    render(
      <ConditionsPanel
        drive={drive}
        view={v}
        now={NOW}
        timeZone="America/Los_Angeles"
        weather={ready(weather!)}
        alerts={ready({ points: [], byPoint: [] })}
        traffic={ready(traffic)}
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByText(/Right now: Not advised/)).toBeInTheDocument();
    expect(screen.getByText('Thunderstorms forecast during the drive.')).toBeInTheDocument();
    expect(screen.getByText(/Safest today:/).parentElement!.textContent).toMatch(/leave today 7 PM/); // dry roads once the storm has drained (rain lingers ~6 h)
  });

  it('shows weather errors with a retry and never says good to go without weather', () => {
    const onRefresh = vi.fn();
    const { v } = view(undefined, { weather: false });
    render(
      <ConditionsPanel
        drive={drive}
        view={v}
        now={NOW}
        weather={{ status: 'error', error: "Couldn't reach the weather service." }}
        alerts={{ status: 'error', error: "Couldn't load National Weather Service alerts." }}
        traffic={ready(traffic)}
        onRefresh={onRefresh}
      />,
    );
    expect(screen.getByText(/Right now: Can't confirm/).parentElement).toHaveTextContent(/Risk \d+ without weather/);
    expect(screen.queryByText(/low-risk time/)).toBeNull(); // unknown, not risky
    expect(screen.getByRole('heading', { name: /next 48 h \(without weather\)/ })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('group', { name: /Risk by start time/ })).getAllByRole('button')[3]);
    expect(screen.getByText(/^Leaving/).parentElement).toHaveTextContent(/Can't confirm · risk \d+ without weather/);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Couldn't reach the weather service/);
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(onRefresh).toHaveBeenCalled();
  });

  it('says it is still checking, not that it failed, while the weather is on its way', () => {
    const v = { ...view(undefined, { weather: false }).v, loading: ['weather'] };
    render(
      <>
        <ConditionsPanel drive={drive} view={v} now={NOW} weather={{ status: 'loading' }} alerts={{ status: 'loading' }} traffic={ready(traffic)} onRefresh={vi.fn()} />
        <NowBadge risk={v.timeline[0]} loading={v.loading} />
        <BestTime view={v} now={NOW} />
      </>,
    );
    expect(screen.getByText('Still checking the weather…')).toBeInTheDocument();
    expect(screen.getByText('Checking the weather…')).toBeInTheDocument();
    expect(screen.queryByText(/couldn.t be loaded/i)).toBeNull();
    expect(screen.queryByText('Can’t tell')).toBeNull();
    // An easy road is not a reason against going now.
    expect(screen.queryByText(/^Right now: (?!Can't confirm)/)).toBeNull();
  });

  it('says when the National Weather Service stands in, and does not call half a day of data a dry day', () => {
    const { v } = view();
    const nws = { ...syntheticWeather(SAMPLE_DRIVE_CENTER, NOW - 7 * HOUR_MS, 57), models: ['nws'] };
    render(
      <ConditionsPanel drive={drive} view={v} now={NOW} weather={ready(nws)} alerts={ready({ points: [], byPoint: [] })} traffic={ready(traffic)} onRefresh={vi.fn()} />,
    );
    expect(screen.getByText(/this is the National Weather Service forecast on its own/)).toBeInTheDocument();
    expect(screen.queryByText(/Last 24 h/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open-Meteo' })).toBeNull();
  });

  it('shows a loading state before anything has been scored', () => {
    render(
      <ConditionsPanel
        drive={drive}
        now={NOW}
        weather={{ status: 'loading' }}
        alerts={{ status: 'loading' }}
        traffic={{ status: 'loading' }}
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByText(/Checking weather and traffic/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Checking/ })).toBeDisabled();
  });
});

describe('One drive’s risk', () => {
  const rainNow = () => view((t) => (t < NOW + 2 * HOUR_MS ? { precipMm: 3, condition: 'rain' } : {})).v;

  it('says now is fine, without a reason, on a clear day', () => {
    const { v } = view();
    render(
      <>
        <NowBadge risk={v.timeline[0]} />
        <BestTime view={v} now={NOW} timeZone="America/Los_Angeles" />
      </>,
    );
    expect(screen.getByText('Fine now')).toHaveClass('badge', 'ok');
    expect(screen.getByText('Now is fine')).toBeInTheDocument();
    expect(screen.queryByText(/^Right now:/)).toBeNull();
  });

  it('names the storm and points to a later window', () => {
    const { v } = view((t) => (t < NOW + 3 * HOUR_MS ? { condition: 'thunder', precipMm: 5 } : {}));
    render(
      <>
        <NowBadge risk={v.timeline[0]} />
        <BestTime view={v} now={NOW} timeZone="America/Los_Angeles" />
      </>,
    );
    expect(screen.getByText('Not now')).toHaveClass('badge', 'danger');
    expect(screen.getByText('Best time to go').nextElementSibling).toHaveTextContent(/^Today 7 PM/);
    expect(screen.getByText('Right now: Thunderstorms forecast during the drive.')).toBeInTheDocument();
  });

  it('never says it is fine when the weather could not be loaded', () => {
    const { v } = view(undefined, { weather: false });
    render(
      <>
        <NowBadge risk={v.timeline[0]} />
        <BestTime view={v} now={NOW} timeZone="America/Los_Angeles" />
      </>,
    );
    expect(screen.getByText('Can’t tell')).toBeInTheDocument();
    expect(screen.queryByText('Now is fine')).toBeNull();
    expect(screen.getByText('Can’t pick a time without the weather')).toBeInTheDocument();
    expect(screen.getByText(/^Weather couldn’t be loaded/)).toBeInTheDocument();
  });

  it('shows how the score is built: each risk times its weight, with reasons', () => {
    render(<RiskBreakdown risk={rainNow().timeline[0]} />);
    const rows = within(screen.getByRole('table', { name: 'How the risk score is built' })).getAllByRole('row');
    expect(rows.map((r) => r.textContent)).toEqual(expect.arrayContaining([expect.stringMatching(/^Weather\d+× 35%= /)]));
    expect(screen.getByText(/Rain during the drive/)).toBeInTheDocument();
  });
});
