// Contract 0.9.8: moments. The detector on hand-made days, and settling
// against stored moments (stable ids, one card per gap). The path through
// the server is in moments-server.test.ts.
import { describe, expect, it } from 'vitest';
import { TUNABLE_DEFAULTS, type Moment } from '../src/contract.js';
import { findMoments, settleMoments, type MSeg, type MTrack, type MomentRider } from '../src/moments.js';

const tun = { ...TUNABLE_DEFAULTS };
const T0 = Date.UTC(2026, 11, 6, 17, 0, 0);
const MIN = 60_000;
const NOW = T0 + 10 * 3600_000; // long after: every run is settled

const run = (start: number, mins: number, o: Partial<MSeg> = {}): MSeg => ({ type: 'run', start, end: start + mins * MIN, name: 'Christmas', difficulty: 'easy', vertical_m: 300, top_speed_mps: 10, ...o });
const seg = (type: string, start: number, mins: number): MSeg => ({ type, start, end: start + mins * MIN, name: null, difficulty: null, vertical_m: 0, top_speed_mps: 0 });

/** A track along `segs`: one fix every 5 s, moving north 3 m/s on runs, standing still otherwise. */
function trackOf(segs: MSeg[], lat0 = 39.6, lon0 = -106.37, latFor?: (t: number) => number): MTrack {
  const tr: MTrack = { t: [], lat: [], lon: [], spd: [] };
  let lat = lat0;
  for (const s of segs) {
    for (let t = s.start; t < s.end; t += 5000) {
      if (s.type === 'run') lat += (3 * 5) / 111_000;
      tr.t.push(t); tr.lat.push(latFor ? latFor(t) : lat); tr.lon.push(lon0); tr.spd.push(s.type === 'run' ? 3 : 0);
    }
  }
  return tr;
}

function rider(id: string, segments: MSeg[], o: Partial<MomentRider> = {}): MomentRider {
  return { id, segments, jumps: [], track: trackOf(segments), priorDifficulties: [], priorRuns: 0, priorDays: 0, ...o };
}

const kinds = (ms: Array<{ kind: string }>) => ms.map((m) => m.kind);

describe('finding moments', () => {
  it('counts an air of a second or more on a run, never on a hop or a lift, and never a short one', () => {
    const segs = [run(T0, 5), seg('lift', T0 + 5 * MIN, 5), seg('hop', T0 + 10 * MIN, 5)];
    const r = rider('a', segs, { jumps: [
      { t: T0 + 2 * MIN, airtime_ms: 1200 }, // on the run
      { t: T0 + 3 * MIN, airtime_ms: 600 }, // too short
      { t: T0 + 7 * MIN, airtime_ms: 1500 }, // on the lift (a dropped phone)
      { t: T0 + 12 * MIN, airtime_ms: 1100 }, // hopping across the flats
      { t: T0 + 4 * MIN, airtime_ms: 3500 }, // longer than any real air
    ] });
    const airs = findMoments([r], tun, NOW).filter((m) => m.kind === 'air');
    expect(airs).toHaveLength(1);
    expect(airs[0]).toMatchObject({ t: T0 + 2 * MIN, value: 1200, place: 'Christmas', rider_ids: ['a'] });
    expect(airs[0].start).toBeGreaterThanOrEqual(T0);
    expect(airs[0].end).toBeLessThanOrEqual(T0 + 5 * MIN);
    expect(airs[0].lat).not.toBeNull();
  });

  it('a new top speed counts after the opening runs and when it beats the best by enough', () => {
    const runs = [run(T0, 5, { top_speed_mps: 12 }), run(T0 + 10 * MIN, 5, { top_speed_mps: 14 }), run(T0 + 20 * MIN, 5, { top_speed_mps: 15.5 }),
      run(T0 + 30 * MIN, 5, { top_speed_mps: 16 }), run(T0 + 40 * MIN, 5, { top_speed_mps: 17.2 })];
    const tops = findMoments([rider('a', runs)], tun, NOW).filter((m) => m.kind === 'top_speed');
    // Run 2 is still an opening run; run 4 beats 15.5 by only 0.5.
    expect(tops.map((m) => m.value)).toEqual([15.5, 17.2]);
  });

  it('a first is a harder run than the rider has ever done, after a couple of runs', () => {
    const runs = [run(T0, 5, { difficulty: 'intermediate', name: 'A' }), run(T0 + 10 * MIN, 5, { name: 'B' }), run(T0 + 20 * MIN, 5, { name: 'C' }),
      run(T0 + 30 * MIN, 5, { difficulty: 'intermediate', name: 'D' }), run(T0 + 40 * MIN, 5, { difficulty: 'advanced', name: 'E' })];
    const firsts = findMoments([rider('a', runs)], tun, NOW).filter((m) => m.kind === 'first');
    // The day's opening blue run is not a first (too early to tell), and so neither is the next blue.
    expect(firsts.map((m) => [m.what, m.place])).toEqual([['advanced', 'E']]);
    // A rider who has ridden black runs before gets no first black.
    const old = findMoments([rider('a', runs, { priorDifficulties: ['advanced'], priorRuns: 30 })], tun, NOW).filter((m) => m.kind === 'first');
    expect(old.map((m) => m.what)).toEqual(['intermediate']);
  });

  it('made it down is a long careful run', () => {
    const runs = [run(T0, 15, { vertical_m: 350, top_speed_mps: 6 }), run(T0 + 20 * MIN, 5, { vertical_m: 350, top_speed_mps: 12 }), run(T0 + 40 * MIN, 5, { vertical_m: 120, top_speed_mps: 4 })];
    const down = findMoments([rider('a', runs)], tun, NOW).filter((m) => m.kind === 'made_it_down');
    expect(down).toHaveLength(1);
    expect(down[0]).toMatchObject({ t: T0 + 15 * MIN, value: 350 });
  });

  it('milestones: 5,000 ft in a day, every tenth run, every tenth day', () => {
    const runs = Array.from({ length: 10 }, (_, i) => run(T0 + i * 10 * MIN, 5, { vertical_m: 200 }));
    const ms = findMoments([rider('a', runs, { priorDays: 9 })], tun, NOW).filter((m) => m.kind === 'milestone');
    const vertical = ms.filter((m) => m.what === 'vertical');
    expect(vertical.map((m) => m.value)).toEqual([1524]);
    // 1524 m is reached 124 m into the eighth run (1400 m before it).
    expect(vertical[0].t).toBe(Math.round(runs[7].start + (124 / 200) * 5 * MIN));
    expect(ms.find((m) => m.what === 'runs')).toMatchObject({ value: 10, t: runs[9].end });
    expect(ms.find((m) => m.what === 'days')).toMatchObject({ value: 10, t: runs[0].start });
  });

  it('a run still going on, at the end of the day so far, has no moments yet', () => {
    const now = T0 + 6 * MIN;
    const r = rider('a', [run(T0, 5, { vertical_m: 2000 })]);
    expect(findMoments([r], tun, now).filter((m) => m.kind === 'milestone')).toEqual([]);
    expect(findMoments([r], tun, T0 + 11 * MIN).filter((m) => m.kind === 'milestone')).toHaveLength(1);
  });

  it('riding together, waiting at the bottom, and one moment for a first shared', () => {
    // Both ride three runs side by side; on the third Ben gets down two minutes early and waits.
    const ben = [run(T0, 5), seg('lift', T0 + 5 * MIN, 5), run(T0 + 10 * MIN, 5), seg('lift', T0 + 15 * MIN, 5),
      run(T0 + 20 * MIN, 5, { difficulty: 'intermediate', name: 'Born Free' }), seg('idle', T0 + 25 * MIN, 10)];
    const dunk = [run(T0, 5), seg('lift', T0 + 5 * MIN, 5), run(T0 + 10 * MIN, 5), seg('lift', T0 + 15 * MIN, 5),
      run(T0 + 20 * MIN, 7, { difficulty: 'intermediate', name: 'Born Free' }), seg('idle', T0 + 27 * MIN, 8)];
    const B = rider('ben', ben), D = rider('dunk', dunk);
    // Same line down: Dunk's track is Ben's, a little slower on the last run.
    D.track = trackOf(dunk);
    const ms = findMoments([B, D], tun, NOW);
    const tog = ms.filter((m) => m.kind === 'together');
    expect(tog.map((m) => m.value)).toEqual([1, 2, 3]);
    expect(tog[2]).toMatchObject({ place: 'Born Free', t: T0 + 27 * MIN });
    expect([...tog[0].rider_ids].sort()).toEqual(['ben', 'dunk']);
    const wait = ms.filter((m) => m.kind === 'waiting');
    expect(wait).toHaveLength(1);
    expect(wait[0]).toMatchObject({ rider_ids: ['ben', 'dunk'], t: T0 + 25 * MIN, end: T0 + 27 * MIN, value: 2 * MIN });
    const first = ms.filter((m) => m.kind === 'first');
    expect(first).toHaveLength(1);
    expect([...first[0].rider_ids].sort()).toEqual(['ben', 'dunk']);
  });

  it('riders on the same run far apart in time are not together', () => {
    const a = rider('a', [run(T0, 5)]);
    const b = rider('b', [run(T0 + 3 * MIN, 5)]);
    expect(kinds(findMoments([a, b], tun, NOW))).not.toContain('together');
  });

  it('met up: far apart for a while, then in the same place', () => {
    const span = [seg('idle', T0, 60)];
    const a = rider('a', span, { track: trackOf(span, 39.6) });
    // B is 2 km north until 40 minutes in, then next to A.
    const b = rider('b', span, { track: trackOf(span, 39.6, -106.37, (t) => (t < T0 + 40 * MIN ? 39.618 : 39.6001)) });
    const met = findMoments([a, b], tun, NOW).filter((m) => m.kind === 'met_up');
    expect(met).toHaveLength(1);
    expect(met[0].t).toBe(T0 + 40 * MIN);
    expect(met[0].value).toBe(40 * MIN);
    // Apart only ten minutes: not a meet-up.
    const c = rider('c', span, { track: trackOf(span, 39.6, -106.37, (t) => (t < T0 + 10 * MIN ? 39.618 : 39.6001)) });
    expect(kinds(findMoments([a, c], tun, NOW))).not.toContain('met_up');
  });

  it('a wreck is a hard jolt while moving and then stopped; bumps ridden out, lifts and a dropped phone are not', () => {
    // 1 s fixes: 6 m/s down the run, then stopped for 30 s after the fall at +60 s, then on again.
    const segs = [run(T0, 5, { trails: JSON.stringify([{ name: 'Upper', start: T0 }, { name: 'Lower', start: T0 + 50_000 }]) }), seg('lift', T0 + 5 * MIN, 5)];
    const tr: MTrack = { t: [], lat: [], lon: [], spd: [] };
    for (let t = T0; t < T0 + 10 * MIN; t += 1000) {
      const fallen = t >= T0 + 61_000 && t < T0 + 90_000;
      const v = t >= T0 + 5 * MIN ? 2 : fallen ? 0.2 : 6;
      tr.t.push(t); tr.lat.push(39.6 + (t - T0) / 1e9); tr.lon.push(-106.37); tr.spd.push(v);
    }
    const r = rider('a', segs, { track: tr, jolts: [
      { t: T0 + 20_000, peak: 120 }, // a big bump ridden out: still going after
      { t: T0 + 60_000, peak: 60 }, // the fall...
      { t: T0 + 64_000, peak: 110 }, // ...and struggling up: the same wreck, sized by the hardest
      { t: T0 + 70_000, peak: 40 }, // under 5 g
      { t: T0 + 7 * MIN, peak: 150 }, // on the lift
    ] });
    const w = findMoments([r], tun, NOW).filter((m) => m.kind === 'wreck');
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ t: T0 + 60_000, start: T0 + 50_000, end: T0 + 80_000, value: 110, place: 'Lower', rider_ids: ['a'] });
    expect(w[0].lat).not.toBeNull();
    // A phone dropped with no track around it: no telling, so nothing.
    expect(findMoments([rider('b', [], { track: { t: [], lat: [], lon: [], spd: [] }, jolts: [{ t: T0, peak: 200 }] })], tun, NOW)).toEqual([]);
    // Never a card: the files arrive long after.
    const { moments } = settleMoments(findMoments([r], tun, NOW), [], tun);
    expect(moments.find((m) => m.kind === 'wreck')?.feed).toBe(false);
  });

  it('copes with nothing at all', () => {
    expect(findMoments([], tun, NOW)).toEqual([]);
    expect(findMoments([rider('a', [])], tun, NOW)).toEqual([]);
  });
});

describe('settling moments', () => {
  const d = (kind: Moment['kind'], t: number, o: Partial<Moment> = {}) => ({ kind, t, start: t - MIN, end: t, rider_ids: ['a'], lat: null, lon: null, place: null, what: null, value: null, ...o });

  it('one card per two minutes, the one that matters most; together and waiting never', () => {
    const { moments } = settleMoments([
      d('top_speed', T0, { value: 15 }), d('air', T0 + 30_000, { value: 1200 }), d('milestone', T0 + 90_000, { what: 'vertical', value: 1524 }),
      d('together', T0 + 200_000, { rider_ids: ['a', 'b'] }), d('first', T0 + 400_000, { what: 'intermediate' }), d('waiting', T0 + 600_000, { rider_ids: ['a', 'b'] }),
    ], [], tun);
    expect(moments.filter((m) => m.feed).map((m) => m.kind)).toEqual(['air', 'first']);
  });

  it('between two new top speeds close together, the faster gets the card', () => {
    const { moments } = settleMoments([d('top_speed', T0, { value: 14.6 }), d('top_speed', T0 + 5000, { value: 15.2, rider_ids: ['b'] })], [], tun);
    expect(moments.filter((m) => m.feed).map((m) => m.value)).toEqual([15.2]);
  });

  it('keeps ids and cards across reprocessing, and only new ones count as added', () => {
    const first = settleMoments([d('air', T0, { value: 1200 }), d('together', T0 + 5 * MIN, { rider_ids: ['a', 'b'] })], [], tun);
    expect(first.added).toHaveLength(2);
    // Processed again with more data: the air shifted a few seconds, a new top speed right after it.
    const again = settleMoments([d('air', T0 + 4000, { value: 1200 }), d('top_speed', T0 + 30_000, { value: 16 }), d('together', T0 + 5 * MIN + 20_000, { rider_ids: ['b', 'a'] })], first.moments, tun);
    expect(again.added.map((m) => m.kind)).toEqual(['top_speed']);
    const air = again.moments.find((m) => m.kind === 'air')!;
    expect(air.id).toBe(first.moments.find((m) => m.kind === 'air')!.id);
    expect(air.feed).toBe(true);
    // The card already went to the air: the top speed right after it gets none.
    expect(again.moments.find((m) => m.kind === 'top_speed')!.feed).toBe(false);
    expect(new Set(again.moments.map((m) => m.id)).size).toBe(3);
  });

  it('the same moment found from scratch gets the same id', () => {
    const a = settleMoments([d('air', T0, { value: 1200 })], [], tun).moments[0].id;
    const b = settleMoments([d('air', T0, { value: 1200 })], [], tun).moments[0].id;
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
