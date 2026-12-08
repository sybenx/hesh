// Slow runs from real phone tracks at Vail. On 2026-12-07 a beginner skis
// about 35 m down in 10 minutes, a few meters at a time, with positions that
// wander more than the rider moves (no runs before 0.9.17); a friend skis a
// slow run with the phone pausing itself mid-run, and a helper follows the
// beginner down a run a watch timed too (both were walks or split runs before
// processing 5). On 2026-12-06 two riders ski down mapped beginner trails at
// walking pace with long stops (a walk before processing 5).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { processRiderDay, type ProcEvent, type ProcPoint, type ProcSegment, type ResortFeatures } from '../../src/processing/index.js';

interface Fixture {
  origin: [number, number];
  features: ResortFeatures;
  tracks: Record<string, { t0: number; rows: Array<[number, number, number, number | null, number | null, number | null, number | null]>; events: ProcEvent[] }>;
}
const load = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')) as Fixture;
const beginner = load('beginner-slow-runs.json');
const trail = load('trail-slow-descent.json');

function track(fx: Fixture, key: string): ProcPoint[] {
  const { t0, rows } = fx.tracks[key];
  return rows.map(([dt, lat, lon, alt, p, spd, acc]) => {
    const pt: ProcPoint = { t: t0 + dt, lat: fx.origin[0] + lat / 1e6, lon: fx.origin[1] + lon / 1e6, src: 'phone' };
    if (alt !== null) pt.alt = alt;
    if (p !== null) pt.p = p;
    if (spd !== null) pt.spd = spd;
    if (acc !== null) pt.acc = acc;
    return pt;
  });
}

function day(fx: Fixture, key: string, withEvents: boolean) {
  return processRiderDay(track(fx, key), withEvents ? fx.tracks[key].events : [], fx.features);
}

const local = (t0: number, hhmmss: string) => {
  // Times in the fixture's day, Mountain Standard Time (UTC-7).
  const d = new Date(t0);
  const [h, m, s] = hhmmss.split(':').map(Number);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h + 7, m, s);
};
const overlaps = (s: ProcSegment, a: number, b: number) => s.start < b && s.end > a;

describe('a beginner\'s slow runs', () => {
  for (const withEvents of [true, false]) {
    const paused = withEvents ? ', with the phone pausing itself every 2 minutes' : '';
    it(`finds both runs, each about 100 ft down${paused}`, () => {
      const t0 = beginner.tracks.learner.t0;
      const r = day(beginner, 'learner', withEvents);
      const runs = r.segments.filter((s) => s.type === 'run');
      expect(runs).toHaveLength(2);
      expect(r.stats.run_count).toBe(2);
      const want: Array<[string, string]> = [['13:06:30', '13:15:10'], ['13:41:50', '13:51:40']];
      for (const [i, [a, b]] of want.entries()) {
        expect(Math.abs(runs[i].start - local(t0, a)) / 1000, `run ${i} start`).toBeLessThan(60);
        expect(Math.abs(runs[i].end - local(t0, b)) / 1000, `run ${i} end`).toBeLessThan(60);
        expect(runs[i].vertical_m).toBeGreaterThan(25);
        expect(runs[i].vertical_m).toBeLessThan(40);
      }
      expect(r.segments.filter((s) => s.type === 'walk' || s.type === 'hop')).toEqual([]);
    });

    it(`finds a friend's slow run after lunch while the phone pauses mid-run (processing 5)${paused}`, () => {
      const t0 = beginner.tracks.friend.t0;
      const r = day(beginner, 'friend', withEvents);
      const a = local(t0, '13:05:00');
      const b = local(t0, '13:17:00');
      const runs = r.segments.filter((s) => s.type === 'run' && overlaps(s, a, b));
      expect(runs).toHaveLength(1);
      expect(Math.abs(runs[0].start - local(t0, '13:06:00')) / 1000, 'start').toBeLessThan(60);
      expect(Math.abs(runs[0].end - local(t0, '13:16:00')) / 1000, 'end').toBeLessThan(60);
      expect(runs[0].vertical_m).toBeGreaterThan(25);
      expect(runs[0].vertical_m).toBeLessThan(40);
      expect(r.segments.filter((s) => (s.type === 'walk' || s.type === 'hop') && overlaps(s, a, b))).toEqual([]);
    });

    it(`starts the helper's run when the skiing starts, in one piece, as long as the watch measured it (processing 5)${paused}`, () => {
      // The watch: 13:42:08 to 13:52:08, 305 m. Before processing 5 the
      // phone's run started at 13:33:50 (standing at the top) and split in two at a 4-minute stop.
      const t0 = beginner.tracks.helper.t0;
      const r = day(beginner, 'helper', withEvents);
      const runs = r.segments.filter((s) => s.type === 'run' && overlaps(s, local(t0, '13:26:00'), local(t0, '13:56:00')));
      expect(runs).toHaveLength(1);
      expect(Math.abs(runs[0].start - local(t0, '13:42:08')) / 1000, 'start').toBeLessThan(90);
      expect(Math.abs(runs[0].end - local(t0, '13:52:08')) / 1000, 'end').toBeLessThan(60);
      expect(runs[0].distance_m).toBeGreaterThan(305 * 0.8);
      expect(runs[0].distance_m).toBeLessThan(305 * 1.2);
    });
  }
});

describe('a slow descent down mapped beginner trails', () => {
  for (const withEvents of [true, false]) {
    for (const key of ['a', 'b']) {
      it(`is a run from the start, not a walk, for rider ${key} (processing 5)${withEvents ? ', with the phone pausing itself' : ''}`, () => {
        const t0 = trail.tracks[key].t0;
        const r = day(trail, key, withEvents);
        const a = local(t0, '15:46:30');
        const b = local(t0, '15:55:00');
        expect(r.segments.filter((s) => s.type === 'walk' && overlaps(s, a, b))).toEqual([]);
        const run = r.segments.find((s) => s.type === 'run' && overlaps(s, a, b));
        expect(run).toBeDefined();
        expect(Math.abs(run!.start - local(t0, '15:46:00')) / 1000, 'start').toBeLessThan(30);
      });
    }
  }
});
