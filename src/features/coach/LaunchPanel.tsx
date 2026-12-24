/** "How to accelerate": pedal, time to 45 mph and upshift (for a CVT, the revs to hold), with the engine's rev range when it is known. */
import type { LaunchGuide } from '../../engine/coach';

const rpm = (n: number) => (Math.round(n / 100) * 100).toLocaleString('en-US');

export function LaunchPanel({ guide, text }: { guide: LaunchGuide; text: string }) {
  const revs = guide.revs;
  // The scale runs a little past the redline, to a round number.
  const top = revs ? Math.ceil(revs.redline / 500) * 500 : 0;
  const at = (n: number) => `${(Math.min(n, top) / top) * 100}%`;
  const span = (b: { lo: number; hi: number }) => ({ left: at(b.lo), width: `${((Math.min(b.hi, top) - b.lo) / top) * 100}%` });
  const ticks = revs ? [2000, 4000, 6000].filter((t) => t <= top - 1500) : [];
  return (
    <section className="car-block" aria-labelledby="car-launch">
      <h2 id="car-launch">How to accelerate</h2>
      <dl className="car-figures">
        <div>
          <dt>of the pedal</dt>
          <dd>{guide.pedal}</dd>
        </div>
        <div>
          <dt>to 45 mph</dt>
          <dd>{guide.seconds} s</dd>
        </div>
        {revs && (
          <div>
            <dt>{revs.stepless ? 'rpm to hold' : 'rpm to upshift'}</dt>
            <dd>{revs.shiftText}</dd>
          </div>
        )}
      </dl>
      {revs && (
        <div
          className="revs"
          role="img"
          aria-label={`Rev range: thriftiest from ${rpm(revs.thrifty.lo)} to ${rpm(revs.thrifty.hi)} rpm${
            revs.strong ? `, pulls hardest from ${rpm(revs.strong.lo)} to ${rpm(revs.strong.hi)} rpm` : ''
          }. ${revs.stepless ? 'Hold about' : 'Upshift at'} ${revs.shiftText} rpm.`}
        >
          <div className="revs-names">
            <span style={{ left: at(revs.thrifty.lo) }}>Thriftiest</span>
            {revs.strong && <span style={{ left: at(revs.strong.lo) }}>Pulls hardest</span>}
          </div>
          <div className="revs-track">
            <span className="revs-thrifty" style={span(revs.thrifty)} />
            {revs.strong && <span className="revs-strong" style={span(revs.strong)} />}
            <span className="revs-shift" style={span(revs.shift)} />
          </div>
          <div className="revs-ticks">
            <span>0</span>
            {ticks.map((t) => (
              <span key={t} style={{ left: at(t) }}>
                {t.toLocaleString('en-US')}
              </span>
            ))}
            <span className="is-end">{top.toLocaleString('en-US')}</span>
          </div>
          <span className="muted">Engine rpm. The outline shows where to {revs.stepless ? 'hold it' : 'upshift'}.</span>
        </div>
      )}
      <details className="car-more">
        <summary>Why this works in your car</summary>
        <p>{text}</p>
      </details>
    </section>
  );
}
