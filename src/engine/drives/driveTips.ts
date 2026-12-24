/**
 * Car-specific how-to tips and cautions for one spirited drive (WORKSTREAM D, engine). Pure text rules.
 * Safety: every tip stays legal and sane (posted limits, own lane, smooth inputs). No tip asks for speed beyond
 * what the road and the posted limit allow.
 */
import { styleDynamics } from '../../shared/style';
import type { CoachCategory, CoachTip, DrivingStyle, SpiritedDrive } from '../../shared/types';
import { ifFeature } from '../vehicleData/confidence';
import { ordinal, withArticle, type CarTraits } from './carTraits';
import type { RoadMetrics } from './fitModel';

interface Candidate {
  /** Lower sorts first (more important). */
  priority: number;
  tip: CoachTip;
}

const MAX_TIPS = 6;

function tip(
  driveId: string,
  topic: string,
  category: CoachCategory,
  title: string,
  body: string,
  impact: CoachTip['impact'],
  priority: number,
): Candidate {
  return { priority, tip: { id: `drive-${driveId}-${topic}`, category, title, body, impact } };
}

function gearTip(driveId: string, m: RoadMetrics, car: CarTraits, charTight: boolean, charFlowing: boolean): Candidate | undefined {
  const n = car.gears;
  if (car.motorDriven || car.transmission === 'single-speed') return undefined;
  if (car.transmission === 'manual') {
    const parts: string[] = [];
    if (charTight) parts.push('2nd gear for hairpins and tight bends');
    if (charFlowing || !charTight) parts.push('3rd or 4th through the sweepers');
    if (m.hasDescent) parts.push('a gear lower than you would climb in on the descents so the engine does some of the braking');
    parts.push(`${n ? ordinal(n) : 'top'} gear for steady cruising at the posted limit`);
    const lead = n ? `With your ${n}-speed manual: ` : 'With your manual: ';
    return tip(
      driveId,
      'gears',
      'shifting',
      'Pick the gear before the corner',
      `${lead}${parts.join(', ')}. Finish your downshift before you turn in, so the car stays settled.`,
      'high',
      charTight || charFlowing ? 2 : 4,
    );
  }
  if (car.transmission === 'cvt') {
    return tip(
      driveId,
      'gears',
      'shifting',
      ifFeature(
        car.vehicle,
        'sport-mode',
        'Use S, L or B mode on hills and bends',
        'Use S, L or B on hills and bends, if your CVT has them',
        'Keep a light, steady pedal on hills and bends',
      ),
      ifFeature(
        car.vehicle,
        'sport-mode',
        `A CVT drones and can hesitate on a twisty road in its normal mode. Use S (sport) in the bends and L or B on the descents (whichever your ${car.model} has) to hold a steady, ready engine speed and get engine braking.`,
        `A CVT drones and can hesitate on a twisty road in its normal mode. If your ${car.model} has S (sport), L or B positions, use S in the bends and L or B on the descents to hold a steady, ready engine speed and get engine braking.`,
        `A CVT drones and can hesitate on a twisty road. Keep a light, steady pedal through the bends so it holds a ready engine speed instead of flaring, and brake early and gently on the descents.`,
      ),
      'medium',
      charTight || charFlowing ? 3 : 5,
    );
  }
  // automatic or dct
  const gearWord = car.transmission === 'dct' ? 'dual-clutch' : 'automatic';
  const ofN = n ? ` (it has ${n} gears)` : '';
  return tip(
    driveId,
    'gears',
    'shifting',
    ifFeature(
      car.vehicle,
      'paddle-shift',
      'Take manual or sport mode in the hills',
      'Use a manual or sport mode in the hills, if you have one',
      'Keep a steady pedal in the hills',
    ),
    ifFeature(
      car.vehicle,
      'paddle-shift',
      `Switch your ${gearWord} to manual or sport mode${ofN} and hold a middle gear through the bends, so it doesn't hunt between ratios. On the descents drop one or two gears so the engine helps the brakes.`,
      `If your ${gearWord} has a manual or sport mode${ofN}, switch to it and hold a middle gear through the bends, so it doesn't hunt between ratios. On the descents drop one or two gears so the engine helps the brakes.`,
      `Keep a steady pedal through the bends so your ${gearWord}${ofN} doesn't hunt between ratios, and ease off early before the descents so it can drop a gear and let the engine help the brakes.`,
    ),
    'medium',
    charTight || charFlowing ? 3 : 5,
  );
}

function cornerTip(driveId: string, m: RoadMetrics, car: CarTraits, style: DrivingStyle): Candidate {
  const dyn = styleDynamics(style);
  let technique: string;
  switch (car.drivetrain) {
    case 'fwd':
      technique =
        'Do your braking in a straight line before the bend, then roll on the throttle smoothly from the middle of the corner; too much throttle mid-bend makes a front-drive car push wide.';
      break;
    case 'rwd':
      technique =
        'Brake before the bend, then add throttle progressively on the way out; abrupt throttle in a tight bend can unsettle a rear-drive car.';
      break;
    case 'awd':
      technique =
        'Brake before the bend and add throttle smoothly on the way out. All-wheel drive adds traction, but do not over-trust the grip, especially in the wet.';
      break;
    default:
      technique =
        'Brake before the bend and add throttle smoothly on the way out. Four-wheel drive helps traction but not stopping or turning, so leave extra room, especially in the wet.';
  }
  const pace =
    dyn.accelIntensity === 'gentle' || dyn.accelIntensity === 'moderate'
      ? 'Lift early and let the car roll into each bend: it is smooth, saves energy and keeps you well inside your margins.'
      : 'Build speed briskly out of each bend where the road ahead is clear, always within the posted limit and your own lane.';
  const extra = car.heavy && m.hairpins ? ' Take the hairpins slowly: a heavy vehicle needs the extra room.' : '';
  return tip(
    driveId,
    'corners',
    'fun',
    'Smooth in, smooth out',
    `${technique} ${pace}${extra}`,
    m.tightN >= 0.4 ? 'high' : 'medium',
    1,
  );
}

function descentTip(driveId: string, m: RoadMetrics, car: CarTraits): Candidate | undefined {
  if (!m.hasDescent) return undefined;
  const grade = Math.round(m.gradePct);
  if (car.motorDriven) {
    return tip(
      driveId,
      'regen',
      'ev',
      'Use strong regen on the descent',
      `${ifFeature(
        car.vehicle,
        'one-pedal',
        'Set regeneration to its strongest (one-pedal) setting',
        'If your car has a one-pedal or strongest-regen setting, select it',
        ifFeature(car.vehicle, 'regen-levels', 'Set regeneration to its strongest level', 'Lift off early', 'Lift off early'),
      )} before the downhill (up to ${grade}%), then slow with the throttle instead of the brake. You get energy back, the brake pads stay cool, and speed stays steady within the limit.`,
      'high',
      2,
    );
  }
  if (car.isHybrid || car.regen) {
    return tip(
      driveId,
      'regen',
      'hybrid',
      'Let the hybrid recover on the descent',
      `On the downhill (up to ${grade}%), lift early and use B or L mode if your ${car.model} has one. The hybrid system turns braking into charge and shares the work with the brakes, which stay cooler.`,
      'medium',
      3,
    );
  }
  let how: string;
  if (car.transmission === 'manual') {
    how = `Drop to ${car.heavy ? '2nd or 3rd' : '3rd'} before the steep part and let the engine hold your speed, then brake in short, firm squeezes rather than dragging the pedal.`;
  } else if (car.transmission === 'cvt') {
    how = ifFeature(
      car.vehicle,
      'regen-levels',
      'Select L (or B) before the steep part so the engine holds your speed, then brake in short, firm squeezes rather than dragging the pedal.',
      'If your CVT has an L or B position, select it before the steep part so the engine holds your speed. Either way, brake in short, firm squeezes rather than dragging the pedal.',
    );
  } else {
    how = `${ifFeature(
      car.vehicle,
      'paddle-shift',
      'Use manual mode to drop a couple of gears',
      'If your automatic has a manual mode or paddles, drop a couple of gears',
      'Lift off early and let the gearbox drop a gear',
    )} before the steep part so the engine holds your speed, then brake in short, firm squeezes rather than dragging the pedal.`;
  }
  const heavy = car.heavy
    ? ` At about ${car.weightText} your ${car.model} carries a lot of heat into the brakes, so start early and keep a longer gap.`
    : '';
  return tip(driveId, 'descent', 'braking', 'Let the engine do the braking downhill', `${how}${heavy}`, car.heavy ? 'high' : 'medium', car.heavy ? 1 : 3);
}

function climbTip(driveId: string, m: RoadMetrics, car: CarTraits): Candidate | undefined {
  if (m.climbN < 0.25) return undefined;
  if (car.motorDriven) {
    return tip(
      driveId,
      'climb',
      'hills',
      'Climb smoothly, recover on the way down',
      `Climbing costs range, so use steady throttle rather than hard pulls (up to ${Math.round(m.gradePct)}%); you get a good share back on the way down.`,
      'medium',
      4,
    );
  }
  const low = car.powerClass === 'low';
  return tip(
    driveId,
    'climb',
    'hills',
    low ? 'Do not fight the hill' : 'Use the power band on the climb',
    low
      ? `With modest power (${car.hpPer1000LbText} hp per 1,000 lb), carry as much speed as is legal into the climb, hold a gear that keeps the engine in its power band, and let speed settle on the steepest parts. Use a pull-out if traffic builds behind you.`
      : `Build a little speed before the climb (within the posted limit), hold a gear that keeps the engine pulling without lugging, and stay smooth on the throttle up to the crest.`,
    low ? 'high' : 'low',
    low ? 2 : 5,
  );
}

function momentumTip(driveId: string, m: RoadMetrics, car: CarTraits): Candidate | undefined {
  if (car.powerClass !== 'low' || m.sweepN < 0.3) return undefined;
  return tip(
    driveId,
    'momentum',
    'fun',
    'Carry your momentum',
    `Your ${car.model} has modest power, so the fun is in not losing speed: look far ahead, brake as little as possible, and let it flow through each sweeper within the posted limit and your own lane.`,
    'high',
    2,
  );
}

function evTorqueTip(driveId: string, car: CarTraits): Candidate | undefined {
  if (!car.motorDriven) return undefined;
  return tip(
    driveId,
    'torque',
    'ev',
    'Roll on the torque gently',
    `Your ${car.model} delivers torque instantly, so squeeze the pedal progressively out of corners. It keeps the tires gripping, and it uses less energy than a hard launch.`,
    'medium',
    3,
  );
}

function coastTip(driveId: string, style: DrivingStyle, car: CarTraits): Candidate {
  const eco = style.exhilaration < 50;
  return tip(
    driveId,
    'coast',
    'coasting',
    'Lift early, coast into bends',
    eco
      ? `Look ahead and lift off the throttle early for bends and junctions so the ${car.model} coasts down instead of braking. It saves energy and keeps the drive relaxed.`
      : `Even on a spirited drive, lifting a moment earlier before a bend lets the car settle and costs almost no time. It also saves energy.`,
    eco ? 'high' : 'low',
    6,
  );
}

function cruiseTip(driveId: string, car: CarTraits): Candidate {
  return tip(
    driveId,
    'cruise',
    'cruising',
    'Hold the limit, keep a steady throttle',
    `On the open stretches, settle at the posted limit with a steady throttle (cruise control helps) and keep a generous gap. Steady cruising is where your ${car.model} is most efficient.`,
    'medium',
    4,
  );
}

export function buildTips(drive: SpiritedDrive, m: RoadMetrics, car: CarTraits, style: DrivingStyle): CoachTip[] {
  const id = drive.id;
  const c = drive.character;
  const charTight = m.tightN >= 0.25;
  const charFlowing = m.sweepN >= 0.3 || c.cornersPerKm >= 0.8;
  const winding = c.cornersPerKm >= 0.8 || charTight;

  const candidates: Array<Candidate | undefined> = [
    gearTip(id, m, car, charTight, charFlowing),
    evTorqueTip(id, car),
    winding ? cornerTip(id, m, car, style) : cruiseTip(id, car),
    winding && m.motorway >= 0.3 ? cruiseTip(id, car) : undefined,
    descentTip(id, m, car),
    climbTip(id, m, car),
    momentumTip(id, m, car),
    coastTip(id, style, car),
  ];
  return candidates
    .filter((c): c is Candidate => c !== undefined)
    .sort((a, b) => a.priority - b.priority)
    .slice(0, MAX_TIPS)
    .map((c) => c.tip);
}

export function buildCautions(drive: SpiritedDrive, m: RoadMetrics, car: CarTraits): string[] {
  const out: string[] = [];

  if (car.evRangeMi) {
    const ratio = m.lengthMi / car.evRangeMi;
    if (ratio > 0.9) {
      out.push(
        `This ${Math.round(m.lengthMi)} mi drive is about as long as your ${car.model}'s ${Math.round(car.evRangeMi)} mi range: charge fully first and plan a charging stop, because spirited driving and climbs use more than the rating.`,
      );
    } else if (ratio > 0.7) {
      out.push(
        `This ${Math.round(m.lengthMi)} mi drive uses most of your ${car.model}'s ${Math.round(car.evRangeMi)} mi range. Start with a full charge and keep a reserve, since climbs and brisk driving use extra.`,
      );
    }
  }

  if (car.heavy && !car.regen && m.steepDescent) {
    out.push(
      `Long descent (up to ${Math.round(m.gradePct)}%) in a vehicle of about ${car.weightText}: use a low gear for engine braking and brake early to avoid overheated brakes.`,
    );
  }

  if (m.unpaved > 0) {
    // A sliver of gravel (a driveway-length connector) is worth a heads-up, not "skip this drive".
    const miles = (m.unpaved * drive.route.lengthM) / 1609.344;
    const amount = m.unpaved < 0.05 ? `A short stretch (about ${miles < 0.1 ? `${Math.max(50, Math.round((miles * 5280) / 50) * 50)} ft` : `${miles < 1 ? miles.toFixed(1) : Math.round(miles)} mi`})` : `About ${Math.round(m.unpaved * 100)}% of this drive`;
    out.push(
      car.offRoadCapable
        ? `${amount} is unpaved. Your ${car.model} can handle it, but check the surface and slow down on loose gravel.`
        : m.unpaved < 0.05
          ? `${amount} is unpaved: take it slowly in ${withArticle(car.model)}, since loose surface and potholes cut grip.`
          : `${amount} is unpaved, which is not ideal for ${withArticle(car.model)}: loose surface, potholes and lower grip. Slow down, or skip this one.`,
    );
  }

  if (car.longBody && m.hairpins) {
    out.push(
      `Very tight hairpins in a vehicle as long as ${withArticle(car.model)}: slow right down, stay in your lane, and watch for oncoming traffic crossing the center line.`,
    );
  }

  if (m.urban >= 0.35 || drive.character.stopsPer10Km >= 3) {
    out.push(
      `Quite a lot of town driving and stops (${Math.round(m.urban * 100)}% urban, about ${Math.max(1, Math.round(m.expectedStops))} stops): expect it to be slower and less fun than the road character suggests.`,
    );
  }

  const populated = drive.character.populatedShare;
  if (typeof populated === 'number' && populated < 0.05 && m.lengthMi >= 40) {
    out.push(
      car.isEv
        ? 'Long stretch far from towns: chargers are few and cell coverage can be patchy. Start well charged and watch for wildlife.'
        : 'Long stretch far from towns: fuel stops are few and cell coverage can be patchy. Fill up first and watch for wildlife.',
    );
  }
  return out;
}
