/** How the risk score is split between the four kinds of risk: one bar, a segment each, and its legend. */
import { CATEGORY_LABEL, SAFETY_CATEGORIES, type SafetyWeights } from '../../../engine/drives/safety/weights';

export function WeightBar({ weights }: { weights: SafetyWeights }) {
  const summary = SAFETY_CATEGORIES.map((c) => `${CATEGORY_LABEL[c]} ${weights[c]}%`).join(', ');
  return (
    <div className="sd-weights">
      <div className="sd-wbar" role="img" aria-label={`Share of the risk score: ${summary}`}>
        {SAFETY_CATEGORIES.map((c) => (
          <span key={c} className={`sd-wbar-seg sd-cat--${c} ${weights[c] ? '' : 'is-none'}`} style={{ flexGrow: weights[c] }}>
            {/* Only the number: names don't fit a narrow segment, the legend has them. */}
            {weights[c] >= 8 ? `${weights[c]}%` : ''}
          </span>
        ))}
      </div>
      <ul className="sd-wlegend" aria-hidden="true">
        {SAFETY_CATEGORIES.map((c) => (
          <li key={c}>
            <span className={`sd-wswatch sd-cat--${c}`} />
            {CATEGORY_LABEL[c]} <strong>{weights[c]}%</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}
