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
import { DriveRiskSection } from './DriveRisk';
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
    expect(screen.getByText(/Right now: Can't confirm/)).toBeInTheDocument();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Couldn't reach the weather service/);
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(onRefresh).toHaveBeenCalled();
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

describe('DriveRiskSection', () => {
  it('shows the verdict, the safest time and the weighted breakdown', () => {
    const { v } = view((t) => (t < NOW + 2 * HOUR_MS ? { precipMm: 3, condition: 'rain' } : {}));
    render(<DriveRiskSection view={v} now={NOW} timeZone="America/Los_Angeles" />);
    const r = v.timeline[0];
    expect(screen.getByText(r.verdict === 'go' ? 'Leaving now is fine' : /^Now: /)).toBeInTheDocument();
    expect(screen.getByText(/Safest today:/)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Why risk \d+\?/));
    const table = screen.getByRole('table', { name: 'How the risk score is built' });
    const rows = within(table).getAllByRole('row');
    expect(rows.map((r) => r.textContent)).toEqual(expect.arrayContaining([expect.stringMatching(/^Weather\d+× 35%= /)]));
    expect(screen.getByText(/Rain during the drive/)).toBeInTheDocument();
  });
});
