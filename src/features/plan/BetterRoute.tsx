/** Offers a route that suits the user better than the one the plan is on; a plan just opened moves to it by itself (useSettleRoute.ts). */
import type { ScoredRoute } from '../../shared/types';

/** Least a cheaper route must save for each minute it takes longer. */
const USD_PER_MIN = 0.1;

/** What the better route brings, and what it costs. Undefined when nobody would notice the difference. */
export function betterRouteText(shown: ScoredRoute, better: ScoredRoute): { title: string; but?: string } | undefined {
  const min = Math.round((shown.timeS - better.timeS) / 60);
  const usd = shown.fuel.costUsd - better.fuel.costUsd;
  const money = `$${Math.abs(usd).toFixed(2)}`;
  const cheaper = usd >= 0.1;
  const dearer = usd <= -0.1 && `costs ${money} more`;
  const slower = min <= -1 && `takes ${-min} min longer`;
  if (min >= 1) return { title: `Faster route: saves ${min} min${cheaper ? ` and ${money}` : ''}`, but: dearer || undefined };
  // Slower as well: only for a saving worth the wait.
  if (cheaper && usd >= -min * USD_PER_MIN) return { title: `Cheaper route: saves ${money}`, but: slower || undefined };
  if (better.funScore - shown.funScore >= 5) return { title: 'More fun route', but: [slower, dearer].filter(Boolean).join(' and ') || undefined };
  return undefined;
}

export function BetterRoute({ shown, better, onSwitch }: { shown: ScoredRoute; better: ScoredRoute; onSwitch: (routeId: string) => void }) {
  const text = betterRouteText(shown, better);
  if (!text) return null;
  return (
    <div className="alert info plan-nocontrols" role="status">
      <span>
        <strong>{text.title}</strong>
        {text.but && `, but ${text.but}`}. {better.route.label}.
      </span>
      <button type="button" className="btn sm" onClick={() => onSwitch(better.route.id)}>
        Switch
      </button>
    </div>
  );
}
