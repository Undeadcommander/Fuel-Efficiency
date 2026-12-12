/**
 * Conditions-aware drive tips: when the road is wet, cold, snowy or dark, the car-specific tips lead with how to
 * drive it in those conditions, and the "brisker" spirited advice is toned down. Always legal and sane. Pure.
 */
import { formatTempF } from '../../../shared/units';
import type { CoachTip } from '../../../shared/types';
import type { CarTraits } from '../carTraits';
import type { DriveRisk } from './risk';
import { tireKindText, type TireAssumption } from './tires';

const BRISK = /Build speed briskly out of each bend[^.]*\./;
const CALM = 'Today, keep the pace gentle: build speed gradually out of each bend and leave a bigger margin than usual.';

/** True when the conditions call for toned-down, conditions-first advice. */
export function conditionsAdverse(r: DriveRisk): boolean {
  const f = r.flags;
  return f.wet >= 0.3 || f.snow || f.ice || f.coldTireLoss >= 0.2 || f.dark || f.fog || r.overrides.length > 0;
}

function tip(driveId: string, topic: string, title: string, body: string, impact: CoachTip['impact'] = 'high'): CoachTip {
  return { id: `drive-${driveId}-cond-${topic}`, category: 'braking', title, body, impact };
}

/** Tips for today's conditions, most important first. */
export function conditionTips(driveId: string, r: DriveRisk, car: CarTraits, tires: TireAssumption): CoachTip[] {
  const f = r.flags;
  const out: CoachTip[] = [];
  if (f.snow || f.ice) {
    out.push(
      tip(
        driveId,
        'ice',
        f.ice ? 'Ice possible: this is not a day for spirited driving' : 'Snow on the road: slow and gentle',
        `Everything takes far longer on ${f.ice ? 'ice' : 'snow'}: brake very early and gently, steer smoothly, and keep a huge gap. ${tires.kind === 'winter' ? 'Your winter tires help a lot, but they do not make ice safe.' : `On ${tireKindText(tires.kind)} tires grip is very low; winter tires make the biggest difference.`}`,
      ),
    );
  }
  if (f.coldTireLoss >= 0.2 && f.minTempC !== undefined) {
    out.push(
      tip(
        driveId,
        'cold-tires',
        'Cold tires grip far less',
        `At ${formatTempF(f.minTempC)}, ${tires.kind === 'performance' ? 'performance (summer) tires' : 'your tires'} go hard and lose much of their grip, and they barely warm up on the road. Brake earlier, keep the throttle gentle out of corners, and treat every bend as if it were damp. ${tires.source === 'class-typical' ? 'If your car has all-season or winter tires, set them in Tune for my car.' : ''}`.trim(),
      ),
    );
  }
  if (f.wet >= 0.3 && !f.ice) {
    const technique =
      car.drivetrain === 'rwd'
        ? `Your rear-drive ${car.model} can step out if you add throttle too early: wait until the car is straight.`
        : car.drivetrain === 'fwd'
          ? `Your front-drive ${car.model} will push wide if you add throttle mid-corner: be patient with the pedal.`
          : `All-wheel drive helps you pull away, not stop or turn: do not over-trust it.`;
    out.push(
      tip(
        driveId,
        'wet',
        'Wet road: double your margins',
        `Stopping distances can double in the wet. Brake in a straight line before each bend, keep steering and pedal inputs smooth, and steer around standing water. ${technique}`,
      ),
    );
  }
  if (f.fog) {
    out.push(tip(driveId, 'fog', 'Fog: drive to what you can see', 'Use low beams and fog lights, slow down so you can stop within the distance you can see, and keep well back from the car ahead.'));
  }
  if (f.dark) {
    out.push(
      tip(
        driveId,
        'dark',
        'In the dark: slow down for corners you cannot see',
        'Corners are much harder to read at night. Slow down so you can stop within your headlights, dip them for oncoming cars, and watch the verges for deer.',
        'medium',
      ),
    );
  } else if (f.dusk) {
    out.push(tip(driveId, 'dusk', 'Dusk and dawn: watch for wildlife', 'Deer are most active around dawn and dusk. Scan the verges, and slow down where you see warning signs.', 'medium'));
  }
  if (f.glare) {
    out.push(tip(driveId, 'glare', 'Low sun: use your visor and slow down', 'Where the sun sits straight ahead, glare can hide corners and oncoming cars. Clean the windshield, use the visor, and slow down when you are dazzled.', 'medium'));
  }
  if (f.wind) {
    out.push(tip(driveId, 'wind', 'Gusty wind: keep both hands on the wheel', 'Expect sudden pushes on exposed stretches and bridges, and branches or debris on the road around blind corners.', 'medium'));
  }
  return out;
}

/**
 * The tips to show for these conditions: conditions-first tips, then the car tips with the brisk spirited advice
 * toned down ("carry your momentum" is dropped while it is slippery). Unchanged when conditions are fine.
 */
export function adaptTips(tips: CoachTip[], driveId: string, r: DriveRisk | undefined, car: CarTraits, tires: TireAssumption): CoachTip[] {
  if (!r || !conditionsAdverse(r)) return tips;
  const slippery = r.flags.wet >= 0.3 || r.flags.snow || r.flags.ice || r.flags.coldTireLoss >= 0.2;
  const adapted = tips
    .filter((t) => !(slippery && t.id.endsWith('-momentum')))
    .map((t) => (BRISK.test(t.body) ? { ...t, body: t.body.replace(BRISK, CALM) } : t));
  return [...conditionTips(driveId, r, car, tires), ...adapted];
}
