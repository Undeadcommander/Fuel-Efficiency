/** The Style dropdown: how to drive, on a gauge and a slider. Energy prices are under Car, traffic re-checks under Leaving. */
import { useAppStore } from '../state/store';
import { ChevronRight } from './icons';
import './panelParts.css';
import { StyleControl } from './StyleControl';
import { StyleGauge } from './StyleGauge';

export function StyleSettings({ onMore }: { onMore: () => void }) {
  const hasCar = useAppStore((s) => Boolean(s.vehicle));
  return (
    <div className="stack">
      <h2 className="sr-only">How you want to drive</h2>
      <StyleControl gauge={StyleGauge} />
      <div className="tb-foot">
        <button type="button" onClick={onMore}>
          {hasCar ? 'Compare all five styles' : 'Choose your car'} <ChevronRight size={18} />
        </button>
      </div>
    </div>
  );
}
