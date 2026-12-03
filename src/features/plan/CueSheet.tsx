/** WORKSTREAM C: printable cue sheet (hidden on screen, the only thing printed while the plan is open). */
import { memo, useMemo } from 'react';
import type { DrivePlan, DrivingCue, ScoredRoute, SignalSettings, VehicleProfile } from '../../shared/types';
import { formatDuration, formatMph, metersToMiles } from '../../shared/units';
import { CONTROL_META, CUE_META, cueGlyph } from './cueMeta';
import { stableCueKeys } from '../map/geometry';
import { sameCueContent } from './CueTimeline';
import { lightSummary, lightValues, type LightValues } from './LightEditor';
import { mpgText } from './planFormat';

export function CueSheet({
  plan,
  route,
  vehicle,
  levelName,
  signals,
}: {
  plan: DrivePlan;
  route?: ScoredRoute;
  vehicle?: VehicleProfile;
  levelName: string;
  signals?: SignalSettings;
}) {
  const keys = useMemo(() => stableCueKeys(plan.cues), [plan.cues]);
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
          {plan.cues.map((c, i) => (
            <CueSheetRow key={keys[i]} cue={c} light={c.controlKey && signals ? lightValues(c.controlKey, c.control, signals) : undefined} />
          ))}
        </tbody>
      </table>
      <p>Never exceed posted limits. Drive to the conditions in front of you.</p>
    </section>
  );
}

/** One printed row; memoized because a long route prints 1,000+ of them and a re-plan changes few. */
const CueSheetRow = memo(
  function CueSheetRow({ cue: c, light }: { cue: DrivingCue; light?: LightValues }) {
    return (
      <tr>
        <td>{metersToMiles(c.atDistanceM).toFixed(1)}</td>
        <td>
          {cueGlyph(c)} {c.control ? CONTROL_META[c.control].shortLabel : CUE_META[c.kind].label}
          {c.targetSpeedMs !== undefined && c.kind !== 'stop' ? ` · ${formatMph(c.targetSpeedMs)}` : ''}
          {light ? ` · ${lightSummary(light)}${light.chanceCustom || light.waitCustom ? ' (custom)' : ''}` : ''}
        </td>
        <td>
          <strong>{c.title}</strong>
          <br />
          {c.detail}
        </td>
      </tr>
    );
  },
  (a, b) =>
    sameCueContent(a.cue, b.cue) &&
    (a.light === b.light ||
      (a.light !== undefined && b.light !== undefined && lightSummary(a.light) === lightSummary(b.light) && a.light.chanceCustom === b.light.chanceCustom && a.light.waitCustom === b.light.waitCustom)),
);
