/**
 * The risk part of one drive: whether now is a good moment (the badge on its row), the best time to go, and a breakdown
 * that shows exactly how the score is built (category risk x weight = points) with the reasons.
 */
import { BAND_LABEL, type DriveRisk as Risk, type RiskVerdict } from '../../../engine/drives/safety/risk';
import { CATEGORY_LABEL } from '../../../engine/drives/safety/weights';
import { capitalize, formatWhen, formatWindow } from './conditionsFormat';
import type { DriveRiskView } from './useDriveRisks';

const NOW: Record<RiskVerdict, { text: string; badge: string }> = {
  go: { text: 'Fine now', badge: 'ok' },
  care: { text: 'Take care', badge: 'warn' },
  'not-advised': { text: 'Not now', badge: 'danger' },
  unknown: { text: 'Can’t tell', badge: '' },
};

export function NowBadge({ risk, loading = [] }: { risk: Risk; loading?: readonly string[] }) {
  if (risk.verdict === 'unknown' && risk.missing.some((m) => loading.includes(m))) return <span className="badge">Checking…</span>;
  const incomplete = risk.missing.some((m) => m === 'weather' || m === 'traffic');
  const now = NOW[risk.verdict];
  return (
    <span className={`badge ${now.badge}`} title={`Risk ${risk.score} of 100, ${BAND_LABEL[risk.band].toLowerCase()}${incomplete ? ' (some conditions could not be loaded)' : ''}`}>
      {now.text}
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
          <h4>
            {CATEGORY_LABEL[c.category]} ({c.available ? c.risk : 'unknown'})
          </h4>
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

/** The best time to go, and what is in the way right now. */
export function BestTime({ view, now, timeZone }: { view: DriveRiskView; now: number; timeZone?: string }) {
  const risk = view.timeline[0];
  if (!risk) return null;
  const { best, loading = [] } = view;
  const failed = risk.missing.filter((m) => !loading.includes(m));
  let label = 'Best time to go';
  let when: string;
  if (risk.verdict === 'go') when = 'Now is fine';
  else if (best?.today) when = capitalize(formatWindow(best.today, now, timeZone));
  else if (best?.next48h) when = capitalize(formatWindow(best.next48h, now, timeZone));
  else if (best?.leastRisky) {
    label = 'No low-risk time in the next 2 days';
    when = `Least risky: ${formatWhen(best.leastRisky.startT, now, timeZone)}`;
  } else if (loading.includes('weather')) when = 'Checking the weather…';
  else {
    label = 'Can’t pick a time without the weather';
    when = 'Check conditions yourself first';
  }
  // What makes now a bad moment: every severe hazard, else the biggest single reason.
  const why =
    risk.overrides.length > 0
      ? risk.overrides.map((o) => o.text)
      : risk.verdict === 'go' || (risk.verdict === 'unknown' && risk.band === 'low')
        ? []
        : [...risk.categories].sort((a, b) => b.points - a.points).flatMap((c) => c.reasons.slice(0, 1)).slice(0, 1);
  return (
    <div className="dr-best">
      <p className="muted">{label}</p>
      <p className="dr-best-when">{when}</p>
      {why.length > 0 && (
        <ul>
          {why.map((w) => (
            <li key={w}>Right now: {w}</li>
          ))}
        </ul>
      )}
      {failed.length > 0 && <p className="muted">{capitalize(failed.join(' and '))} couldn’t be loaded, so this may be off.</p>}
    </div>
  );
}
