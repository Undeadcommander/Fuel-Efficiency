/** What a driving style changes, in words: no figures, because those depend on the car and the trip. */
import type { EfficiencyLevelId } from '../shared/types';
import './StyleFeel.css';

const FEEL: Record<EfficiencyLevelId, readonly [starts: string, slowing: string, roads: string]> = {
  hypermile: ['As gentle as traffic allows', 'Long coasts, hardly any braking', 'The ones that burn the least fuel'],
  eco: ['Gentle', 'Coasting first, brakes last', 'Low fuel first, then time'],
  balanced: ['Normal', 'Coasting when there’s room', 'A bit of everything: fuel, time and fun'],
  spirited: ['Brisk', 'Braking a little later', 'Fun first, then fuel and time'],
  exhilarating: ['Quick', 'Braking later and firmer', 'The most fun ones'],
};
/** The same in a line or two, short enough to stay in view next to the slider. */
export const FEEL_SENTENCE: Record<EfficiencyLevelId, string> = {
  hypermile: 'Squeeze every mile out of the tank. Patient starts, long coasts, no hurry.',
  eco: 'Easygoing and thrifty. You’ll save fuel without holding anyone up.',
  balanced: 'Drive like you normally do, minus the wasted fuel.',
  spirited: 'Quicker starts and better roads, for a little more fuel.',
  exhilarating: 'The fun way there: quick starts and the best roads. Fuel comes last.',
};
const NAMES = ['Starts', 'Slowing down', 'Roads it picks'] as const;

export function StyleFeel({ levelId }: { levelId: EfficiencyLevelId }) {
  return (
    <div className="style-feel">
      <dl>
        {NAMES.map((name, i) => (
          <div key={name}>
            <dt>{name}</dt>
            {/* Keyed by its text: only what changed fades in. */}
            <dd key={FEEL[levelId][i]}>{FEEL[levelId][i]}</dd>
          </div>
        ))}
      </dl>
      <p>Every style stays within the speed limit.</p>
    </div>
  );
}
