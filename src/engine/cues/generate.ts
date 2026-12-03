/**
 * WORKSTREAM C: turns a planned speed profile into DrivingCues that say
 * exactly where and how to accelerate, cruise, coast, brake and stop, plus
 * hills, traffic and (at spirited/exhilarating) fun-but-legal technique.
 */
import { pointAtDistance } from '../../shared/geo';
import { DEFAULT_SIGNAL_SETTINGS, isLight, signalKey } from '../../shared/signals';
import type { CueKind, DrivingCue, Maneuver, RouteCandidate, SignalSettings, TrafficControlKind, TrafficSeverity } from '../../shared/types';
import { mphToMs } from '../../shared/units';
import { stoppedFuel } from '../physics';
import { controlKey, siteExpectation, type ControlStopDelta } from './controls';
import type { Hill, PlannedStop, SlowPoint, TwistySection } from './features';
import { M_ACCEL, M_BRAKE, M_COAST, M_CRUISE, modeRuns, type SpeedPlan } from './profile';
import { gridIndex, kindAt, type RouteGrid } from './sampling';
import {
  accelerateHow,
  adverb,
  brakeHow,
  capitalize,
  coastHow,
  cruiseHow,
  dist,
  feet,
  gearAt,
  mph,
  ordinal,
  pct,
  placeFromDescription,
  rpmText,
  streetOf,
  type CueContext,
} from './text';

export interface CueInputs {
  route: RouteCandidate;
  grid: RouteGrid;
  hills: Hill[];
  twisty: TwistySection[];
  stops: PlannedStop[];
  slows: SlowPoint[];
  merges: Array<{ idx: number; maneuver: Maneuver }>;
  plan: SpeedPlan;
  base: SpeedPlan;
  ctx: CueContext;
  signals?: SignalSettings;
  controlDeltas?: ControlStopDelta[];
}

interface RawCue extends DrivingCue {
  priority: number;
  critical: boolean;
  /** Never deduped (pull-away after a stop, info). */
  exempt: boolean;
  /** A light/yield cue: if it is dropped, its savedFuel moves to the cue that covers it (counts and savings stay consistent). */
  foldSaved: boolean;
}

const PRIORITY: Record<CueKind, number> = {
  stop: 9,
  traffic: 8,
  brake: 7,
  coast: 6,
  'hill-climb': 5,
  'hill-descent': 5,
  fun: 4,
  accelerate: 4,
  cruise: 2,
  info: 1,
};

/** Cues closer than this are merged/deduped (critical ones survive). */
export const MIN_CUE_GAP_M = 100;

/** Accelerate cues shorter than this, or to a target below MIN_ACCEL_TARGET_MS, aren't worth a cue ("pull away to 0 mph"). */
export const MIN_ACCEL_CUE_M = 100;
export const MIN_ACCEL_TARGET_MS = mphToMs(3);

const SEVERITY_WORD: Record<TrafficSeverity, string> = {
  slow: 'Slow',
  queuing: 'Queuing',
  stationary: 'Stop-and-go',
  closed: 'Closure',
  roadwork: 'Roadwork',
  unknown: 'Slow',
};

export function generateCues(inp: CueInputs): DrivingCue[] {
  const { route, grid, plan, base, ctx } = inp;
  const { n, dist: D, limit } = grid;
  const v = plan.v;
  const cues: RawCue[] = [];
  let seq = 0;

  const saved = (i0: number, i1: number): number | undefined => {
    const a = Math.max(0, Math.min(n - 1, i0));
    const b = Math.max(0, Math.min(n - 1, i1));
    if (b <= a) return undefined;
    const s = base.cumFuel[b] - base.cumFuel[a] - (plan.cumFuel[b] - plan.cumFuel[a]);
    return s > 1e-4 ? Math.round(s * 10000) / 10000 : undefined;
  };

  const push = (
    kind: CueKind,
    idx: number,
    title: string,
    detail: string,
    extra: Partial<DrivingCue> & { endIdx?: number; critical?: boolean; exempt?: boolean; foldSaved?: boolean } = {},
  ) => {
    const at = extra.atDistanceM ?? D[Math.max(0, Math.min(n - 1, idx))];
    const p = route.points.length ? pointAtDistance(route.points, at) : { lat: grid.lat[idx], lng: grid.lng[idx] };
    const { endIdx, critical, exempt, foldSaved, ...rest } = extra;
    cues.push({
      id: `${kind}-${Math.round(at)}-${seq++}`,
      kind,
      atDistanceM: at,
      ...(endIdx !== undefined && endIdx > idx ? { endDistanceM: D[Math.min(n - 1, endIdx)] } : {}),
      lat: p.lat,
      lng: p.lng,
      title,
      detail,
      ...rest,
      priority: PRIORITY[kind],
      critical: critical ?? (kind === 'stop' || kind === 'traffic'),
      exempt: exempt ?? false,
      foldSaved: foldSaved ?? false,
    });
  };

  const stopsByIdx = [...inp.stops].sort((a, b) => a.idx - b.idx);
  const slowsByIdx = [...inp.slows].sort((a, b) => a.idx - b.idx);
  /** First entry (lowest idx) within [idx - before, idx + after] of an idx-sorted list (binary search). */
  const near = <T extends { idx: number }>(list: T[], idx: number, before: number, after: number): T | undefined => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].idx < idx - before) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length && list[lo].idx <= idx + after ? list[lo] : undefined;
  };

  /** What the car is slowing for at sample e (end of a decel zone). */
  const reasonAt = (startIdx: number, e: number): { text: string; stop?: PlannedStop } => {
    const stop = near(stopsByIdx, e, 3, 3);
    if (stop) {
      if (stop.arrival) return { text: 'your destination', stop };
      if (stop.control?.kind === 'stop-sign') {
        return { text: stop.control.crossStreet ? `the stop sign at ${stop.control.crossStreet}` : 'the stop sign', stop };
      }
      if (stop.control?.kind === 'all-way-stop') {
        return { text: stop.control.crossStreet ? `the all-way stop at ${stop.control.crossStreet}` : 'the all-way stop', stop };
      }
      const st = streetOf(stop.maneuver);
      return { text: st ? `the stop for ${st}` : 'the stop ahead', stop };
    }
    const slow = near(slowsByIdx, e, 3, 3);
    if (slow) {
      const st = streetOf(slow.maneuver);
      const dir = /left/.test(slow.maneuver.type) ? 'left' : /right/.test(slow.maneuver.type) ? 'right' : '';
      if (slow.maneuver.type === 'roundabout') return { text: 'the roundabout' };
      return { text: `the ${dir ? `${dir} ` : ''}turn${st ? ` onto ${st}` : ''}` };
    }
    const after = Math.min(n - 1, e + 1);
    if (limit[after] < limit[startIdx] - 0.5) return { text: `the ${mph(limit[after])} mph zone` };
    for (let k = e; k <= Math.min(n - 1, e + 4); k++) {
      const ti = grid.trafficIdx[k];
      if (ti >= 0 && grid.trafficIdx[startIdx] < 0) {
        const place = placeFromDescription(route.traffic[ti]?.description);
        return { text: place ? `slow traffic near ${place}` : 'the slow traffic ahead' };
      }
    }
    for (let k = e; k <= Math.min(n - 1, e + 3); k++) if (plan.curveCap[k] < v[startIdx] - 1) return { text: 'the bend' };
    const descent = inp.hills.find((h) => h.kind === 'descent' && Math.abs(h.startIdx - e) <= 15);
    if (descent) return { text: 'and over the crest' };
    return { text: `back down to ${mph(v[e])} mph` };
  };

  const runs = modeRuns(plan, grid, 60);
  /** Lowest posted limit on [a, b]: advice for a stretch must respect its strictest limit. */
  const minLimit = (a: number, b: number) => {
    let m = Infinity;
    for (let k = Math.max(0, a); k <= Math.min(n - 1, b); k++) m = Math.min(m, limit[k]);
    return Number.isFinite(m) ? m : limit[Math.max(0, Math.min(n - 1, a))];
  };

  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    const s = run.startIdx;
    const eNext = Math.min(n - 1, run.endIdx + 1);
    const lenM = D[eNext] - D[s];

    if (run.mode === M_ACCEL) {
      const v0 = v[s];
      const v1 = v[eNext];
      const fromStop = v0 < 0.5;
      if (v1 - v0 < 2.2 && !fromStop) continue;
      const accel = lenM > 0 ? (v1 * v1 - v0 * v0) / (2 * lenM) : 0;
      const seconds = plan.cumTime[eNext] - plan.cumTime[s] - plan.dwell[eNext];
      const merge = inp.merges.find((m) => m.idx >= s - Math.round(250 / grid.step) && m.idx <= eNext);
      const slow = near(slowsByIdx, s, 3, 3);
      const stop = near(stopsByIdx, s, 1, 1);
      const limitUp = limit[Math.min(n - 1, eNext)] > limit[Math.max(0, s - 3)] + 0.5;
      const trafficClears = s > 0 && grid.trafficIdx[Math.max(0, s - 2)] >= 0 && grid.trafficIdx[eNext] < 0;
      const target = mph(v1);
      const how = accelerateHow(ctx, { fromStop, targetMs: v1, seconds, accelMs2: accel, merge: Boolean(merge) });
      const savedFuel = saved(s, eNext);
      if (merge) {
        const st = streetOf(merge.maneuver) ?? 'the highway';
        if (ctx.fun) {
          push('fun', s, `Strong, legal merge onto ${st}`, `Use the whole ramp to reach traffic speed (~${target} mph). ${how}`, {
            endIdx: eNext,
            targetSpeedMs: v1,
            intensity: ctx.dyn.accelIntensity,
          });
        } else {
          push('accelerate', s, `Merge onto ${st}: build to ${target} mph`, how, {
            endIdx: eNext,
            targetSpeedMs: v1,
            intensity: ctx.dyn.accelIntensity === 'gentle' ? 'moderate' : ctx.dyn.accelIntensity,
            savedFuel,
          });
        }
        continue;
      }
      if (v1 < MIN_ACCEL_TARGET_MS || lenM < MIN_ACCEL_CUE_M) continue;
      let title: string;
      if (fromStop && s === 0) title = `Pull away ${adverb(ctx)} to ${target} mph`;
      else if (fromStop) {
        const st = stop && !stop.arrival ? streetOf(stop.maneuver) : undefined;
        const prep = stop?.control && stop.maneuver.type === 'straight' ? 'from' : 'onto';
        title = `Pull away ${adverb(ctx)}${st ? ` ${prep} ${st}` : ''} to ${target} mph`;
      } else if (slow) {
        const st = streetOf(slow.maneuver);
        title = ctx.fun
          ? `Smooth, brisk corner exit${st ? ` onto ${st}` : ''}: roll on to ${target} mph`
          : `Out of the turn${st ? ` onto ${st}` : ''}: build ${adverb(ctx)} to ${target} mph`;
      } else if (limitUp) title = `Limit rises to ${mph(limit[eNext])} mph: build ${adverb(ctx)} to ${target} mph`;
      else if (trafficClears) title = `Traffic clears: build back ${adverb(ctx)} to ${target} mph`;
      else title = `Accelerate ${adverb(ctx)} to ${target} mph`;
      push('accelerate', s, title, how, {
        endIdx: eNext,
        targetSpeedMs: v1,
        intensity: ctx.dyn.accelIntensity,
        savedFuel,
        exempt: fromStop,
      });
      continue;
    }

    if (run.mode === M_CRUISE) {
      if (lenM < 1200) continue;
      // Split at posted-limit changes so one cue never spans a limit drop ("Cruise at 65" into a 50 zone).
      const pieces: Array<[number, number]> = [];
      let ps = s;
      for (let k = s + 1; k <= eNext; k++) {
        if (k === eNext || Math.abs(limit[k] - limit[ps]) > 0.45) {
          pieces.push([ps, k]);
          ps = k;
        }
      }
      if (pieces.length === 0) pieces.push([s, eNext]);
      for (const [cs, ce] of pieces) {
        const segM = D[ce] - D[cs];
        if (segM < 1200) continue;
        let inTraffic = 0;
        for (let k = cs; k <= ce; k++) if (grid.trafficIdx[k] >= 0) inTraffic++;
        if (inTraffic > (ce - cs + 1) / 2) continue; // the traffic cue covers it
        const mid = Math.round((cs + ce) / 2);
        let vMed = v[mid];
        // Typical cruise speed: the most common rounded mph within the stretch.
        const counts = new Map<number, number>();
        for (let k = cs; k <= ce; k++) counts.set(mph(v[k]), (counts.get(mph(v[k])) ?? 0) + 1);
        let best = 0;
        for (const [k, c] of counts)
          if (c > best) {
            best = c;
            vMed = k * 0.44704;
          }
        // Never advise more than the strictest limit on this stretch (the boundary point belongs to the next one).
        const lim = minLimit(cs, Math.max(cs, ce - 1));
        vMed = Math.min(vMed, lim);
        let lo = Infinity;
        let hi = -Infinity;
        let maxG = 0;
        let traffic = false;
        for (let k = cs; k <= ce; k++) {
          const e = grid.elev[k];
          if (Number.isFinite(e)) {
            lo = Math.min(lo, e);
            hi = Math.max(hi, e);
          }
          maxG = Math.max(maxG, Math.abs(grid.grade[k]));
          if (grid.trafficIdx[k] >= 0) traffic = true;
        }
        const flat = !grid.hasElevation || (hi - lo < 12 && maxG < 0.02);
        const motorway = kindAt(grid, mid) === 'motorway';
        const sweetSpot = ctx.cfg.ecoBand > 0 && motorway && vMed < lim * ctx.cfg.cruiseFraction - 0.3 && vMed >= lim - 4.6;
        const title = `Cruise at ${mph(vMed)} mph${segM > 1600 ? ` for ${dist(segM)}` : ''}`;
        push('cruise', cs, title, cruiseHow(ctx, vMed, { motorway, flat, traffic, limitMs: lim, sweetSpot }), {
          endIdx: ce,
          targetSpeedMs: vMed,
          savedFuel: saved(cs, ce),
        });
      }
    }
  }

  // ---- Deceleration zones: where to lift off, and brake only if needed -----------
  const seg = (k: number) => D[Math.min(n - 1, k + 1)] - D[k];
  for (let i = 0; i < n - 1; ) {
    if (!(v[i + 1] < v[i] - 0.01)) {
      i++;
      continue;
    }
    const s = i;
    let e = i + 1;
    while (e < n - 1 && v[e + 1] < v[e] - 0.01) e++;
    i = e;
    const stopAtEnd = near(stopsByIdx, e, 2, 2);
    const drop = v[s] - v[e];
    if (drop < 2 && !stopAtEnd) continue;
    let coastM = 0;
    let brakeM = 0;
    let fc = -1;
    let fb = -1;
    for (let k = s; k < e; k++) {
      if (plan.mode[k] === M_COAST) {
        coastM += seg(k);
        if (fc < 0) fc = k;
      } else if (plan.mode[k] === M_BRAKE) {
        brakeM += seg(k);
        if (fb < 0) fb = k;
      }
    }
    if (coastM + brakeM < (D[e] - D[s]) * 0.5) continue; // mostly a gentle bleed under throttle (climbs)
    const reason = reasonAt(s, e);
    const toStop = reason.stop ? ' to a stop' : ` to ${mph(v[e])} mph`;
    const coastEnd = fc >= 0 && fb > fc ? fb : e;
    const coastShed = fc >= 0 ? v[fc] - v[coastEnd] : 0;
    if (coastM >= 60 && (fb < 0 || fc < fb) && (coastShed >= 1.3 || fb < 0)) {
      // Coast first, brake (if at all) at the end.
      const lenM = D[coastEnd] - D[fc];
      const target = /^(back|and) /.test(reason.text) ? reason.text : `to ${reason.text}`;
      const title = ctx.kind === 'ev' ? `Ease to zero power: glide ${dist(lenM)} ${target}` : `Lift off now: coast ${dist(lenM)} ${target}`;
      let detail = coastHow(ctx, v[fc], v[coastEnd]);
      if (fb > fc && v[fb] - v[e] > 0.5) detail += ` Then ${brakeHow(ctx)} from ${mph(v[fb])} mph${toStop}.`;
      else if (reason.stop) detail += ' Finish with a light touch of the brake.';
      if (!ctx.fun && reason.stop && !reason.stop.arrival) detail += ' Rolling up slowly often means the queue moves before you fully stop.';
      push('coast', fc, title, detail, { endIdx: e, targetSpeedMs: v[e], savedFuel: saved(fc, e) });
    } else if (fb >= 0 && (brakeM >= 40 || v[fb] - v[e] >= 2)) {
      let brakeEnd = e;
      for (let k = fb; k < e; k++)
        if (plan.mode[k] !== M_BRAKE) {
          brakeEnd = k;
          break;
        }
      const descent = grid.grade[fb] < -0.02;
      const vAfter = v[brakeEnd];
      const how = ctx.fun ? 'smoothly' : 'gently';
      const coastAfter = brakeEnd < e && D[e] - D[brakeEnd] >= 60;
      const title = coastAfter
        ? `Brake ${how} to ${mph(vAfter)} mph, then coast ${/^(back|and) /.test(reason.text) ? reason.text : `to ${reason.text}`}`
        : reason.stop
          ? reason.text === 'the stop ahead'
            ? `Brake ${how} to a stop`
            : `Brake ${how} to a stop for ${reason.text.replace(/^the stop for /, '')}`
          : reason.text === 'and over the crest'
            ? `Brake ${how} to ${mph(v[e])} mph over the crest`
            : `Brake ${how} to ${mph(v[e])} mph for ${reason.text.replace(/^back down to \d+ mph$/, 'the slower stretch')}`;
      const why = descent
        ? 'Coasting can’t shed speed on this downhill. '
        : ctx.cfg.coastPreference >= 0.6 && coastM < 60
          ? 'Coasting alone can’t shed enough speed here. '
          : '';
      const cornering = /bend|turn|roundabout/.test(reason.text);
      const technique =
        ctx.fun && cornering
          ? 'Brake progressively in a straight line and finish before you turn in, then roll back on smoothly.'
          : `${capitalize(brakeHow(ctx))}, early and progressive.`;
      const then = coastAfter ? ` Then lift off and coast the last ${dist(D[e] - D[brakeEnd])}${toStop}.` : '';
      push('brake', fb, title, `${why}${technique}${then}`, { endIdx: e, targetSpeedMs: v[e], savedFuel: saved(fb, e) });
    }
  }

  // ---- Stops -----------------------------------------------------------------
  for (const st of inp.stops) {
    const m = st.maneuver;
    if (st.arrival) {
      push('stop', st.idx, `Arrive${m.instruction && !/^arrive$/i.test(m.instruction) ? `: ${m.instruction.replace(/^Arrive (at|in)\s*/i, '')}` : ''}`, arrivalDetail(ctx), {
        targetSpeedMs: 0,
      });
      continue;
    }
    const instr = m.instruction ? m.instruction.replace(/^\w/, (c) => c.toLowerCase()) : 'continue';
    if (st.control && (st.control.kind === 'stop-sign' || st.control.kind === 'all-way-stop')) {
      const place = st.control.crossStreet ? ` at ${st.control.crossStreet}` : '';
      const turnSuffix = m.type !== 'straight' ? `, then ${instr}` : '';
      const title =
        st.control.kind === 'all-way-stop'
          ? `All-way stop${place}: full stop, take turns${turnSuffix}`
          : `Stop sign${place}: full stop${turnSuffix}`;
      push('stop', st.idx, title, controlStopDetail(ctx, st), {
        targetSpeedMs: 0,
        control: st.control.kind,
      });
      continue;
    }
    push('stop', st.idx, `Stop, then ${instr}`, stopDetail(ctx, st), { targetSpeedMs: 0 });
  }

  // ---- Traffic lights, pedestrian signals & yields ---------------------------
  const signals = inp.signals ?? DEFAULT_SIGNAL_SETTINGS;
  const idleRate = stoppedFuel(ctx.model, 1);
  // Stop and brake cues so far, sorted by start, with a running max of their ends: O(log n) coverage checks.
  const covers = cues.filter((c) => c.kind === 'stop' || c.kind === 'brake').sort((a, b) => a.atDistanceM - b.atDistanceM);
  const maxEnd: number[] = [];
  const maxEndAt: number[] = [];
  covers.forEach((c, k) => {
    const e = c.endDistanceM ?? -Infinity;
    const better = k === 0 || e > maxEnd[k - 1];
    maxEnd.push(better ? e : maxEnd[k - 1]);
    maxEndAt.push(better ? k : maxEndAt[k - 1]);
  });
  /** Index of the last cover starting at or before x (-1 if none). */
  const lastStartingBy = (x: number) => {
    let lo = 0;
    let hi = covers.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (covers[mid].atDistanceM <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  };
  /** A stop or brake cue at the same spot (starting within 80 m, or spanning it). */
  const coverFor = (at: number): RawCue | undefined => {
    const k = lastStartingBy(at + 80);
    if (k >= 0 && covers[k].atDistanceM >= at - 80) return covers[k];
    const j = lastStartingBy(at + 20);
    return j >= 0 && maxEnd[j] >= at - 20 ? covers[maxEndAt[j]] : undefined;
  };
  for (const d of inp.controlDeltas ?? []) {
    if (d.drawnAsStop) continue;
    const c = d.control;
    const at = d.site.distanceM;
    const e = siteExpectation(d, signals, ctx.cfg.coastPreference, idleRate);
    const savedQty = e.baseFuel - e.planFuel;
    const savedFuel = savedQty > 1e-4 ? Math.round(savedQty * 10000) / 10000 : undefined;
    // A stop or brake cue already covers this spot: it carries the light's saving instead of a duplicate cue.
    const cover = coverFor(at);
    if (cover) {
      if (savedFuel) cover.savedFuel = Math.round(((cover.savedFuel ?? 0) + savedFuel) * 10000) / 10000;
      continue;
    }
    const lim = limit[Math.max(0, Math.min(n - 1, d.idx))];
    const { title, detail } = probabilisticControlText(ctx, c.kind, c.crossStreet, e.p, lim);
    const latLng = Number.isFinite(c.lat) && Number.isFinite(c.lng) ? c : pointAtDistance(route.points, at);
    push('coast', d.idx, title, detail, {
      atDistanceM: at,
      lat: latLng.lat,
      lng: latLng.lng,
      savedFuel,
      control: c.kind,
      foldSaved: true,
      ...(isLight(c.kind) ? { controlKey: latLng === c ? controlKey(c) : signalKey(latLng) } : {}),
    });
  }

  // ---- Hills ---------------------------------------------------------------------
  for (const h of inp.hills) {
    if (Math.abs(h.deltaM) < 20 || h.endM - h.startM < 300) continue;
    const len = h.endM - h.startM;
    if (h.kind === 'climb') {
      const lead = ctx.cfg.hillStrategy > 0 ? Math.round(400 / grid.step) : 0;
      const idx = Math.max(0, h.startIdx - lead);
      const vBase = v[h.startIdx];
      const vCrest = v[h.endIdx];
      const lim = minLimit(h.startIdx, h.endIdx);
      const stopInside = inp.stops.some((st) => !st.arrival && st.idx > h.startIdx && st.idx < h.endIdx);
      const parts: string[] = [];
      let target = vCrest;
      if (ctx.cfg.hillStrategy > 0) {
        const vApproach = v[idx];
        const builds = mph(vBase) - mph(vApproach) >= 2;
        const bleeds = mph(vBase) - mph(vCrest) >= 2;
        if (builds) parts.push(`Build to ${mph(vBase)} mph before the base (within the ${mph(lim)} mph limit).`);
        parts.push(
          bleeds
            ? `${builds ? 'Then hold' : 'Hold'} the pedal steady and let speed bleed to ~${mph(vCrest)} mph by the crest instead of pressing harder.`
            : 'Hold a steady, light pedal up the climb and accept losing a couple of mph rather than pressing harder.',
        );
        if (ctx.kind === 'ice' && ctx.vehicle.transmission !== 'manual') parts.push('Press gently so the gearbox doesn’t kick down.');
        if (ctx.kind === 'ice' && ctx.vehicle.transmission === 'manual') parts.push(`Downshift only if revs fall below ~${rpmText(ctx.model.minCruiseRpm)}.`);
        if (ctx.kind === 'ev') parts.push('Keep the power meter steady rather than chasing speed.');
        if (ctx.kind === 'hybrid') parts.push('The engine will run; keep the meter out of the Power zone.');
      } else {
        const vClimb = vBase >= 2 ? vBase : Math.max(vBase, plan.want[Math.min(h.endIdx, h.startIdx + 1)]);
        const g = climbGear(ctx, vClimb);
        const gearTip =
          ctx.kind !== 'ice'
            ? ''
            : g && ctx.vehicle.transmission === 'manual'
              ? `: ${ordinal(g.gear)} gear keeps ~${rpmText(g.rpm)} for response`
              : ': let the gearbox hold a lower gear (Sport mode) for response';
        const hold = Math.min(lim, vClimb);
        target = hold;
        parts.push(`Hold ${mph(hold)} mph up the climb${gearTip}. Ease off before the crest and let the car roll over it.`);
      }
      if (stopInside) parts.push('There’s a stop partway up: pull away smoothly on the grade.');
      push('hill-climb', idx, `Climb ahead: +${feet(h.deltaM)} over ${dist(len)} (${pct(h.avgGrade)})`, parts.join(' '), {
        endIdx: h.endIdx,
        targetSpeedMs: target,
        savedFuel: saved(idx, h.endIdx),
      });
    } else {
      const lim = minLimit(h.startIdx, h.endIdx);
      const steep = h.avgGrade <= -0.05 || h.maxGrade <= -0.07;
      let detail: string;
      if (ctx.kind === 'ev' || ctx.kind === 'hybrid')
        detail = `Glide, then use light regen${ctx.kind === 'ev' ? ' (or lift partly)' : ' (B mode if fitted)'} to hold ${mph(lim)} mph: free energy back into the battery. Brake only if regen can't hold the limit.`;
      else
        detail = `Lift off and stay in gear: fuel cut-off makes this stretch free. Let gravity carry you up to the ${mph(lim)} mph limit, then brake lightly to hold it.`;
      if (steep) detail += ` Long, steep grade: ${ctx.kind === 'ice' ? 'select a lower gear' : 'lean on regen'} to save your brakes.`;
      push('hill-descent', h.startIdx, `Descent: −${feet(h.deltaM)} over ${dist(len)} (${pct(h.avgGrade)})`, detail, {
        endIdx: h.endIdx,
        targetSpeedMs: lim,
        savedFuel: saved(h.startIdx, h.endIdx),
      });
    }
  }

  // ---- Traffic -------------------------------------------------------------------
  route.traffic.forEach((t) => {
    if (!(t.endDistanceM > t.startDistanceM)) return;
    const sIdx = gridIndex(grid, t.startDistanceM);
    const eIdx = gridIndex(grid, t.endDistanceM);
    // Lift-off point: start of the slow-down that ends at the queue.
    let lift = sIdx;
    let j = Math.min(n - 1, sIdx + 2);
    const jMin = Math.max(1, sIdx - 10);
    while (j > jMin && !(v[j - 1] > v[j] + 0.01)) j--;
    if (v[j - 1] > v[j] + 0.01) {
      lift = j;
      while (lift > 0 && v[lift - 1] > v[lift] + 0.01 && D[sIdx] - D[lift - 1] < 3000) lift--;
    }
    if (D[sIdx] - D[lift] < 100) lift = Math.max(0, sIdx - Math.round(250 / grid.step));
    const place = placeFromDescription(t.description);
    const crawl = grid.trafficSpeed[Math.min(n - 1, sIdx + 1)];
    const delayMin = Math.max(1, Math.round(t.delaySeconds / 60));
    const word = SEVERITY_WORD[t.severity] ?? 'Slow';
    const title = `${word} traffic ${place ? `near ${place}` : 'ahead'}: ${dist(t.endDistanceM - t.startDistanceM)}, +${delayMin} min`;
    const crawlMph = Number.isFinite(crawl) ? Math.max(3, mph(crawl)) : undefined;
    let detail =
      t.severity === 'closed'
        ? 'Road closure reported: expect a detour or a long wait. Slow early and follow signs.'
        : `Lift off early and roll into the queue. Leave a 3-4 s gap so you can creep at a steady ~${crawlMph ?? 10} mph instead of stop-and-go: smoother, safer, and easier on fuel and brakes.`;
    if (ctx.kind === 'hybrid') detail += ' A light pedal keeps you in EV mode at crawling speeds.';
    if (ctx.kind === 'ev') detail += ' Slow traffic is where EVs shine; one-pedal regen handles the small slow-downs.';
    if (ctx.kind === 'ice' && ctx.vehicle.transmission === 'manual') detail += ' Stay in 1st/2nd and use the gap instead of the clutch.';
    detail += ` Adds about ${delayMin} min.`;
    push('traffic', lift, title, detail, {
      endIdx: eIdx,
      targetSpeedMs: Number.isFinite(crawl) ? crawl : undefined,
      savedFuel: saved(lift, eIdx),
    });
  });

  // ---- Fun (spirited / exhilarating only) -----------------------------------------
  if (ctx.fun) {
    // Split twisty stretches at stops/turns so each cue names one road; skip town streets.
    const breaks = [...inp.stops.map((x) => x.idx), ...inp.slows.map((x) => x.idx)].sort((a, b) => a - b);
    const pieces: TwistySection[] = [];
    for (const tw of inp.twisty) {
      const after = Math.round(150 / grid.step);
      let a = tw.startIdx;
      for (const b of [...breaks.filter((x) => x > tw.startIdx && x < tw.endIdx), tw.endIdx]) {
        let urban = 0;
        for (let k = a; k <= b; k++) if (kindAt(grid, k) === 'urban') urban++;
        if (D[b] - D[a] >= 1200 && urban < (b - a + 1) / 2) pieces.push({ ...tw, startIdx: a, endIdx: b, startM: D[a], endM: D[b] });
        a = Math.min(b + after, tw.endIdx);
      }
    }
    for (const tw of pieces) {
      let maxLim = 0;
      for (let k = tw.startIdx; k <= tw.endIdx; k++) maxLim = Math.max(maxLim, limit[k]);
      const man = [...route.maneuvers].reverse().find((m) => m.distanceM <= tw.startM + 50 && streetOf(m));
      const st = streetOf(man);
      const len = tw.endM - tw.startM;
      let how: string;
      if (ctx.kind === 'ev') how = 'Use regen to set your entry speed, then feed in torque smoothly from the apex.';
      else if (ctx.vehicle.transmission === 'manual') {
        const g = gearAt(ctx, Math.min(maxLim, v[tw.startIdx]));
        how = `Hold ${g ? (g.gear > 3 ? '3rd/4th' : '2nd/3rd') : 'a lower gear'} to keep ~${rpmText(Math.min(ctx.model.redlineRpm * 0.65, 4500))} for instant response; rev-match your downshifts.`;
      } else if (ctx.vehicle.transmission === 'cvt') how = 'Use Sport or manual mode so the CVT holds revs between bends.';
      else how = 'Manual mode or the paddles: hold a gear between bends so the car is ready to pull.';
      push(
        'fun',
        tw.startIdx,
        `Twisty section: ${dist(len)} of bends${st ? ` on ${st}` : ''}`,
        `Brake in a straight line before each bend, turn in smoothly and roll on from the apex: never above the ${mph(maxLim)} mph limit or faster than you can see to stop. ${how}`,
        { endIdx: tw.endIdx, intensity: ctx.dyn.accelIntensity },
      );
    }
  }

  return dedupe(cues);
}

/** Gear (manual) that puts revs near the middle of the band on a climb. */
function climbGear(ctx: CueContext, v: number): { gear: number; rpm: number } | undefined {
  const gears = ctx.vehicle.gears ?? (ctx.vehicle.transmission === 'manual' ? 6 : undefined);
  if (!gears || ctx.kind === 'ev') return undefined;
  const target = ctx.model.redlineRpm * 0.55;
  const top = v * ctx.model.topGearRpmPerMs;
  let best: { gear: number; rpm: number } | undefined;
  for (let g = gears; g >= 1; g--) {
    const rpm = top * Math.pow(1.22, gears - g);
    if (rpm > ctx.model.redlineRpm * 0.8) break;
    if (!best || Math.abs(rpm - target) < Math.abs(best.rpm - target)) best = { gear: g, rpm };
  }
  return best;
}

function stopDetail(ctx: CueContext, st: PlannedStop): string {
  const parts: string[] = [];
  if (ctx.kind === 'hybrid') parts.push('The engine shuts off while you wait; pull away on battery.');
  else if (ctx.kind === 'ev') parts.push('Hold the car on the brake (or Auto Hold); waiting costs almost nothing.');
  else if (ctx.vehicle.startStop) parts.push('Auto start-stop cuts the engine while you wait; keep the brake held.');
  else parts.push('Idle without revving; a long wait burns fuel for nothing.');
  if (st.dwellS > 0 && ctx.fun) parts.push('When it’s clear, pull away briskly but smoothly: no wheelspin, no racing the car beside you.');
  return parts.join(' ');
}

function controlStopDetail(ctx: CueContext, st: PlannedStop): string {
  const parts: string[] = [];
  if (ctx.kind === 'ev') parts.push('Ease to zero power early and let regen bring you to a complete stop at the line.');
  else if (ctx.kind === 'hybrid') parts.push('Lift off early so regen slows you smoothly to a full stop at the line.');
  else parts.push('Lift off early in gear (fuel cut-off) and coast smoothly to a full stop at the line.');

  if (st.control?.kind === 'all-way-stop') parts.push('Take turns in order of arrival.');
  if (ctx.kind === 'hybrid') parts.push('The engine shuts off at the line; pull away on battery.');
  else if (ctx.kind === 'ev') parts.push('Hold on the brake (or Auto Hold); waiting uses almost nothing.');
  else if (ctx.vehicle.startStop) parts.push('Auto start-stop cuts the engine while you stop; keep the brake held.');
  else parts.push('Come to a complete stop without revving.');
  if (!ctx.fun) parts.push(`When clear, pull away ${adverb(ctx)}.`);
  else parts.push('When clear, pull away briskly but smoothly: no wheelspin and stay within the posted limit.');
  return parts.join(' ');
}

function probabilisticControlText(
  ctx: CueContext,
  kind: TrafficControlKind,
  crossStreet: string | undefined,
  p: number,
  limitMs: number,
): { title: string; detail: string } {
  const pctRed = Math.round(p * 100);
  const place = crossStreet ? ` at ${crossStreet}` : '';
  const lim = mph(limitMs);

  const glideOrCoast =
    ctx.kind === 'ev'
      ? 'ease to zero power and glide'
      : ctx.kind === 'hybrid'
        ? 'lift off early for light regen'
        : 'lift off early in gear (fuel cut-off) and coast';

  if (kind === 'yield') {
    const title = `Yield${place}: scan early, carry momentum if clear`;
    const detail = ctx.fun
      ? `Check cross traffic early; ${glideOrCoast} if someone is coming, or merge cleanly without exceeding the ${lim} mph limit.`
      : `Scan the cross street early (~${pctRed}% chance of stopping) and ${glideOrCoast} so you can merge smoothly without a full stop if clear.`;
    return { title, detail };
  }

  if (kind === 'pedestrian-signal') {
    const title = `Crosswalk signal${place} (stops ~${pctRed}% of the time): watch for pedestrians`;
    const detail = ctx.fun
      ? `Watch the crosswalk ahead and ${glideOrCoast} if active—never push through a flashing or yellow crosswalk, and stay at or below ${lim} mph.`
      : `Scan the crosswalk ahead; if active, ${glideOrCoast} to a clean stop for pedestrians.`;
    return { title, detail };
  }

  // Traffic light ('signal')
  const title =
    p <= 0
      ? `Light${place} (usually green): maintain steady pace`
      : `Light${place} (red ~${pctRed}% of the time): ${ctx.fun ? 'read early, stop cleanly if needed' : 'lift early if stale'}`;

  if (ctx.fun) {
    return {
      title,
      detail: `Watch the light ahead: if it turns yellow or red, ${glideOrCoast}, then brake smoothly to a clean stop—never run a yellow or red, and stay within the ${lim} mph limit.`,
    };
  }
  const idleNote =
    ctx.kind === 'ev' || ctx.kind === 'hybrid'
      ? 'If you do stop, waiting uses almost nothing.'
      : ctx.vehicle.startStop
        ? 'If red, auto start-stop saves fuel while you wait.'
        : 'If red, stop gently and idle without revving.';
  const timingTip =
    p <= 0
      ? `Maintain a steady pace within ${lim} mph; ${glideOrCoast} if the signal changes.`
      : `If it’s red or stale green, ${glideOrCoast} so it can turn green before you have to stop. ${idleNote}`;
  return { title, detail: timingTip };
}

function arrivalDetail(ctx: CueContext): string {
  if (ctx.kind === 'ev') return 'Lift early and let regen bring you in; plug in if you can.';
  if (ctx.kind === 'hybrid') return 'Roll in on battery and let regen do the stopping.';
  return 'Coast the last stretch and stop gently.';
}

function dedupe(cues: RawCue[]): DrivingCue[] {
  cues.sort((a, b) => a.atDistanceM - b.atDistanceM || b.priority - a.priority);
  const kept: RawCue[] = [];
  let last: RawCue | undefined;
  let lastAt = -1;
  for (const c of cues) {
    if (c.exempt || c.kind === 'info') {
      kept.push(c);
      continue;
    }
    if (!last || c.atDistanceM - last.atDistanceM >= MIN_CUE_GAP_M || (c.critical && last.critical)) {
      lastAt = kept.push(c) - 1;
      last = c;
      continue;
    }
    // Too close to the previous cue: keep the more important one. A dropped light/yield cue's saving moves to
    // the kept cue, so the cue sheet's savings still add up over every counted intersection.
    const fold = (from: RawCue, to: RawCue) => {
      if (from.foldSaved && from.savedFuel) to.savedFuel = Math.round(((to.savedFuel ?? 0) + from.savedFuel) * 10000) / 10000;
    };
    if ((c.critical && !last.critical) || (!last.critical && c.priority > last.priority)) {
      fold(last, c);
      kept[lastAt] = c;
      last = c;
    } else fold(c, last);
  }
  // In-place replacement above can put a later cue before an exempt one; restore distance order (stable).
  kept.sort((a, b) => a.atDistanceM - b.atDistanceM);
  return kept.map(({ priority: _p, critical: _c, exempt: _e, foldSaved: _f, ...cue }) => cue);
}
