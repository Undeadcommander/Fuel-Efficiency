/** WORKSTREAM C: printable cue sheet (hidden on screen, the only thing printed while the plan is open). */
import type { DrivePlan, ScoredRoute, VehicleProfile } from '../../shared/types';
import { formatDuration, formatMph, metersToMiles } from '../../shared/units';
import { CUE_META } from './cueMeta';
import { mpgText } from './planFormat';

export function CueSheet({ plan, route, vehicle, levelName }: { plan: DrivePlan; route?: ScoredRoute; vehicle?: VehicleProfile; levelName: string }) {
  return (
    <section className="cue-sheet" aria-hidden>
      <h1>Throttle Coach cue sheet</h1>
      <p>
        {route?.route.label ?? 'Selected route'} · {vehicle?.label ?? 'Your car'} · {levelName} · {formatDuration(plan.travelTimeS)} ·{' '}
        {mpgText(vehicle, plan.estimate.mpg)} planned
      </p>
      <ul className="cue-sheet-summary">
        {plan.summary.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ul>
      <table>
        <thead>
          <tr>
            <th>Mile</th>
            <th>Cue</th>
            <th>Do this</th>
          </tr>
        </thead>
        <tbody>
          {plan.cues.map((c) => (
            <tr key={c.id}>
              <td>{metersToMiles(c.atDistanceM).toFixed(1)}</td>
              <td>
                {CUE_META[c.kind].glyph} {CUE_META[c.kind].label}
                {c.targetSpeedMs !== undefined && c.kind !== 'stop' ? ` · ${formatMph(c.targetSpeedMs)}` : ''}
              </td>
              <td>
                <strong>{c.title}</strong>
                <br />
                {c.detail}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>Never exceed posted limits. Drive to the conditions in front of you.</p>
    </section>
  );
}
