// A beginner's slow runs, from a real phone track (Vail, 2026-12-07): about
// 35 m down in 10 minutes each, a few meters at a time, with positions that
// wander more than the rider moves. Before 0.9.16 the day had no runs.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { processRiderDay, type ProcEvent, type ProcPoint, type ResortFeatures } from '../../src/processing/index.js';

interface Fixture {
  origin: [number, number];
  features: ResortFeatures;
  tracks: Record<string, { t0: number; rows: Array<[number, number, number, number | null, number | null, number | null, number | null]> }>;
  events: ProcEvent[];
}
const fx = JSON.parse(readFileSync(new URL('../fixtures/beginner-slow-runs.json', import.meta.url), 'utf8')) as Fixture;

function track(key: string): ProcPoint[] {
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

const local = (t0: number, hhmmss: string) => {
  // Times in the fixture's day, Mountain Standard Time (UTC-7).
  const d = new Date(t0);
  const [h, m, s] = hhmmss.split(':').map(Number);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h + 7, m, s);
};

describe('a beginner\'s slow runs', () => {
  for (const withEvents of [true, false]) {
    it(`finds both runs, each about 100 ft down${withEvents ? ', with the phone pausing itself every 2 minutes' : ''}`, () => {
      const t0 = fx.tracks.learner.t0;
      const r = processRiderDay(track('learner'), withEvents ? fx.events : [], fx.features);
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
  }
});
