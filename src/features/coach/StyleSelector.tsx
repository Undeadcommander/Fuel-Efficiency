/**
 * WORKSTREAM A owns src/features/coach/**. STUB: replace with the
 * efficiency <-> exhilaration control (5 levels + fine slider + preferences).
 */
import { useAppStore } from '../../state/store';

export function StyleSelector() {
  const style = useAppStore((s) => s.style);
  const setExhilaration = useAppStore((s) => s.setExhilaration);
  return (
    <section className="card">
      <h2>Efficiency vs. exhilaration</h2>
      <input
        type="range"
        min={0}
        max={100}
        value={style.exhilaration}
        onChange={(e) => setExhilaration(Number(e.target.value))}
        aria-label="Exhilaration"
      />
      <p className="muted">Level: {style.levelId}</p>
    </section>
  );
}
