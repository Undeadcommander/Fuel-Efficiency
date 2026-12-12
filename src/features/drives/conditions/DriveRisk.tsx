/**
 * The risk part of one drive card: the score for leaving now, the verdict, the best time to go, and a breakdown
 * that shows exactly how the score is built (category risk x weight = points) with the reasons.
 */
import { BAND_LABEL, VERDICT_TEXT, type DriveRisk as Risk } from '../../../engine/drives/safety/risk';
import { CATEGORY_LABEL } from '../../../engine/drives/safety/weights';
import { BAND_BADGE, capitalize, formatWhen, formatWindow } from './conditionsFormat';
import type { DriveRiskView } from './useDriveRisks';

export function RiskBadge({ risk }: { risk: Risk }) {
  const incomplete = risk.missing.some((m) => m === 'weather' || m === 'traffic');
  return (
    <span className={`badge ${BAND_BADGE[risk.band]}`} title={incomplete ? 'Incomplete: some conditions could not be loaded' : undefined}>
      Risk {risk.score}
      {incomplete ? '*' : ''} · {BAND_LABEL[risk.band]}
    </span>
  );
}

/** The "how is this built" table for one evaluation. */
export function RiskBreakdown({ risk }: { risk: Risk }) {
  const total = risk.categories.reduce((s, c) => s + c.points, 0);
  const knownWeight = risk.categories.reduce((s, c) => s + (c.available ? c.weight : 0), 0);
  return (
    <div className="stack gap-sm">
      <table className="sd-risk-table">
        <caption className="sr-only">How the risk score is built</caption>
        <thead>
          <tr>
            <th scope="col">Category</th>
            <th scope="col">Risk</th>
            <th scope="col">Weight</th>
            <th scope="col">Points</th>
          </tr>
        </thead>
        <tbody>
          {risk.categories.map((c) => (
            <tr key={c.category} className={c.available ? '' : 'is-missing'}>
              <th scope="row">
                <span className={`sd-wswatch sd-cat--${c.category}`} aria-hidden />
                {CATEGORY_LABEL[c.category]}
              </th>
              <td>{c.available ? c.risk : '—'}</td>
              <td>× {c.weight}%</td>
              <td>{c.available ? `= ${c.points.toFixed(1)}` : 'n/a'}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Score</th>
            <td colSpan={3}>
              {knownWeight > 0 && knownWeight < 100
                ? `${total.toFixed(1)} of the ${knownWeight}% known, scaled to ${Math.round((total * 100) / knownWeight)}`
                : Math.round(total)}
              {risk.overrides.length > 0
                ? risk.score > Math.round(knownWeight > 0 && knownWeight < 100 ? (total * 100) / knownWeight : total)
                  ? ` → raised to ${risk.score} by a severe hazard`
                  : ' · a severe hazard makes it High'
                : ''}
            </td>
          </tr>
        </tfoot>
      </table>
      {risk.categories.map((c) => (
        <div key={c.category} className="stack gap-xs">
          <h5 className="eyebrow">
            {CATEGORY_LABEL[c.category]} ({c.available ? c.risk : 'unknown'})
          </h5>
          <ul className="sd-list">
            {c.reasons.slice(0, 4).map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

export function DriveRiskSection({ view, now, timeZone }: { view: DriveRiskView; now: number; timeZone?: string }) {
  const risk = view.timeline[0];
  if (!risk) return null;
  const best = view.best;
  const leaveLabel = risk.verdict === 'go' ? 'Leaving now is fine' : `Now: ${VERDICT_TEXT[risk.verdict]}`;
  let bestText: string | undefined;
  if (best?.today) bestText = `Safest today: ${formatWindow(best.today, now, timeZone)} (risk ${best.today.score})`;
  else if (best?.next48h) bestText = `Safest: ${formatWindow(best.next48h, now, timeZone)} (risk ${best.next48h.score})`;
  else if (best?.leastRisky) bestText = `No low-risk time in the next 48 h. Least risky: ${formatWhen(best.leastRisky.startT, now, timeZone)} (risk ${best.leastRisky.score})`;

  return (
    <div className="sd-risk stack gap-xs">
      <p className="sd-risk-line">
        <strong>{leaveLabel}</strong>
        {bestText ? <span className="subtle"> · {bestText}</span> : null}
      </p>
      {risk.overrides.length > 0 && (
        <div className="alert danger" role="note">
          <ul className="sd-list">
            {risk.overrides.map((o) => (
              <li key={o.key}>{o.text}</li>
            ))}
          </ul>
        </div>
      )}
      {risk.missing.length > 0 && (
        <p className="subtle sd-helper">
          {capitalize(risk.missing.join(' and '))} couldn't be loaded, so this score is incomplete{risk.verdict === 'unknown' ? ': check conditions yourself before you go' : ''}.
        </p>
      )}
      <details className="sd-tips">
        <summary>Why risk {risk.score}?</summary>
        <RiskBreakdown risk={risk} />
      </details>
    </div>
  );
}
