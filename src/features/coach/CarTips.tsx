/** Every tip for the car, most fuel saved first, each linked to where it applies on the current trip. */
import { useMemo } from 'react';
import type { CoachReport, CoachTip } from '../../shared/types';
import { isPlanStale, useAppStore } from '../../state/store';
import { requestTip } from '../plan/openTip';
import { placeTips } from '../plan/tipSpots';
import { goTo } from '../../shell/goTo';

const ANY_TIME = new Set<CoachTip['category']>(['climate', 'maintenance']);
const saving = (t: CoachTip) => t.estSavingsPct ?? 0;
const pct = (n: number) => `${n >= 10 ? Math.round(n) : n}%`;

export function CarTips({ report, carName }: { report: CoachReport; carName: string }) {
  const plan = useAppStore((s) => s.plan);
  const scored = useAppStore((s) => s.routes.scored);
  const stale = useAppStore(isPlanStale);
  const where = useMemo(() => {
    if (!plan || stale) return new Map<string, string>();
    const route = scored.find((s) => s.route.id === plan.routeId)?.route;
    return new Map(placeTips(report.tips, plan, route).map((p) => [p.tip.id, p.where]));
  }, [plan, scored, stale, report.tips]);

  const groups = useMemo(() => {
    const sorted = [...report.tips].sort((a, b) => saving(b) - saving(a));
    return [
      { name: 'On the road', tips: sorted.filter((t) => !ANY_TIME.has(t.category) && t.category !== 'fun') },
      { name: 'Fun (and legal)', tips: sorted.filter((t) => t.category === 'fun') },
      { name: 'Any time', tips: sorted.filter((t) => ANY_TIME.has(t.category)) },
    ].filter((g) => g.tips.length);
  }, [report.tips]);
  const most = Math.max(1, ...report.tips.map(saving));

  return (
    <>
      <h2 className="ws-title" tabIndex={-1}>
        {report.tips.length} tips for your {carName}
      </h2>
      <p className="muted">Fuel saved against a typical driver. Savings overlap, so they don’t add up.</p>
      {groups.map((g) => (
        <section key={g.name} className="cp-group" aria-label={g.name}>
          <h3>{g.name}</h3>
          <ul className="cp-tips">
            {g.tips.map((t) => {
              const at = where.get(t.id);
              return (
                <li key={t.id} className={`cp-tip ${t.category === 'fun' ? 'is-fun' : ''}`}>
                  <div className="cp-tip-save">
                    {t.estSavingsPct ? (
                      <>
                        <strong>
                          <span className="sr-only">Saves about </span>
                          {pct(t.estSavingsPct)}
                        </strong>
                        <span className="cp-tip-bar" style={{ width: `${Math.max(8, (t.estSavingsPct / most) * 100)}%` }} aria-hidden />
                      </>
                    ) : (
                      <strong>{t.category === 'fun' ? 'Fun' : t.impact === 'low' ? 'Small' : 'Helps'}</strong>
                    )}
                  </div>
                  <div className="cp-tip-text">
                    <strong className="cp-tip-title">{t.title}</strong>
                    <p>{t.body}</p>
                    {at && (
                      <button
                        type="button"
                        className="cp-tip-link"
                        onClick={() => {
                          requestTip(t.id);
                          goTo('plan');
                        }}
                      >
                        On your trip: {at}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </>
  );
}
