/** "Tips for your car", for this drive: the ones that matter most on this road, each marking where it applies. */
import { useState } from 'react';
import type { PlacedTip } from './tipSpots';
import { MAX_ROUTE_TIPS } from './tipSpots';

const NUMBER = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six'];

/** "4%", "0.5%"; undefined when the tip is about feel or upkeep rather than fuel. */
export const savingText = (pct: number | undefined) => (pct ? `${pct >= 10 ? Math.round(pct) : pct}%` : undefined);

export function TipsView({
  placed,
  total,
  carName,
  selectedId,
  onSelect,
  onAll,
}: {
  placed: readonly PlacedTip[];
  /** How many tips the car has in all. */
  total: number;
  carName: string;
  selectedId?: string;
  onSelect: (id: string | undefined) => void;
  onAll: () => void;
}) {
  const top = placed.slice(0, MAX_ROUTE_TIPS);
  // Opened for a tip further down the list (from the car page or a leg): it is listed too.
  const [openedFor] = useState(selectedId);
  const extra = placed.slice(MAX_ROUTE_TIPS).filter((p) => p.tip.id === openedFor);
  const shown = [...top, ...extra];
  return (
    <div className="plan-tips">
      <div className="plan-tips-intro">
        <strong>
          {top.length
            ? `${NUMBER[top.length]} of your ${total} tips ${top.length === 1 ? 'matters' : 'matter'} most on this road.`
            : 'None of your tips stand out on this road.'}
        </strong>
        {shown.length > 0 && <span className="muted">Pick one to see where it applies. The number is the fuel it can save.</span>}
      </div>
      <ul className="plan-tip-list">
        {shown.map(({ tip, where }) => {
          const on = tip.id === selectedId;
          const saves = savingText(tip.estSavingsPct);
          return (
            <li key={tip.id}>
              <button type="button" className="plan-tip" aria-pressed={on} onClick={() => onSelect(on ? undefined : tip.id)}>
                <span className="plan-tip-text">
                  <strong>{tip.title}</strong>
                  <span className="muted">{tip.body}</span>
                  <span className="plan-tip-where">{where}</span>
                </span>
                {saves && (
                  <span className="plan-tip-save">
                    <span className="sr-only">Saves about </span>
                    {saves}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <button type="button" className="link-row plan-all-tips" onClick={onAll}>
        <span className="link-row-text">
          <strong>
            All {total} tips for your {carName}
          </strong>
        </span>
        <span aria-hidden>→</span>
      </button>
    </div>
  );
}
