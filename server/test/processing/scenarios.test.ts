// Every scripted ski day, scored against its ground truth. Prints a
// precision table; set DETAIL=1 for per-segment lines, or
// DETAIL=<scenario> for one scenario with the lift candidates considered.
import { afterAll, describe, expect, it } from 'vitest';
import { explainRiderDay, processRiderDay } from '../../src/processing/index.js';
import { formatChecks, formatTable, score, type Score } from './score.js';
import { scenarios } from './synth/scenarios.js';

const all = scenarios(Number(process.env.K ?? 0));
const scores: Score[] = [];
const detail = process.env.DETAIL;

describe('scenarios', () => {
  for (const sc of all) {
    it(sc.name, () => {
      const t0 = performance.now();
      const res = processRiderDay(sc.points, sc.events, sc.features);
      const ms = Math.round(performance.now() - t0);
      const s = score(sc, res, ms);
      scores.push(s);
      if (detail === '1' || detail === sc.name) {
        console.log(`\n== ${sc.name}: ${sc.about}\n${formatChecks(s)}`);
        if (detail === sc.name) {
          const ex = explainRiderDay(sc.points, sc.events, sc.features);
          console.log(ex.result.segments.map((g) => `${g.type} ${new Date(g.start).toISOString().slice(11, 19)}-${new Date(g.end).toISOString().slice(11, 19)} ${g.name ?? ''} v=${g.vertical_m} d=${g.distance_m} top=${g.top_speed_mps}`).join('\n'));
          for (const c of ex.lifts) {
            console.log(`  cand ${c.origin} ${new Date(c.t0).toISOString().slice(11, 19)}-${new Date(c.t1).toISOString().slice(11, 19)} ${c.line ?? '-'} ${c.ok ? 'OK' : 'no'} ${c.reasons.join('; ')} ${c.m ? `climb=${c.m.climb.toFixed(0)} v=${c.m.vMed.toFixed(2)} cv=${c.m.cv.toFixed(2)} lat=${c.m.latP90.toFixed(0)} mov=${c.m.movingS}` : ''}`);
          }
          console.log('clean', ex.clean, 'shift', ex.sourceShift);
        }
      }

      // Every lift found, every run (bar what the data cannot show), nothing invented.
      expect(s.missed.filter((t) => t.type === 'lift').map((t) => `${t.type} ${t.name}`)).toEqual([]);
      expect(s.missed.filter((t) => t.type === 'run').length).toBeLessThanOrEqual(sc.runSlack);
      expect(s.falsePos.map((p) => `${p.type} ${p.name}`)).toEqual([]);
      // A walk or hop never takes time from a run or a lift ride.
      expect(s.travelOnRides).toBeLessThanOrEqual(10);
      expect(s.runs.truth - s.runs.pred).toBeGreaterThanOrEqual(0);
      expect(s.runs.truth - s.runs.pred).toBeLessThanOrEqual(sc.runSlack);
      // Boundaries: at most one scored segment outside the tolerance.
      expect(s.expected - s.boundaryOk).toBeLessThanOrEqual(Math.max(1, Math.floor(s.expected * 0.1)));
      // Sparse data (minute-apart fixes) cannot place boundaries finer than its spacing.
      expect(s.timeAcc).toBeGreaterThan(sc.timeFloor ?? (sc.tolS >= 60 ? 0.9 : 0.93));
      expect(s.names.wrong).toEqual([]);
      if (sc.vertTol !== null) expect(Math.abs(s.vertical.pred - s.vertical.truth)).toBeLessThanOrEqual(sc.vertTol * s.vertical.truth + 5);
      if (sc.speedTol !== null) expect(Math.abs(s.top.pred - s.top.truth)).toBeLessThanOrEqual(sc.speedTol * s.top.truth);
      if (sc.distTol !== null) expect(Math.abs(s.distance.pred - s.distance.truth), "distance").toBeLessThanOrEqual(sc.distTol * s.distance.truth + 20);
      expect(s.air.pred).toBe(s.air.truth);

      // Shape of the output.
      const segs = res.segments;
      for (let i = 1; i < segs.length; i++) expect(segs[i].start).toBe(segs[i - 1].end);
      for (const g of segs) expect(g.end).toBeGreaterThan(g.start);
      if (segs.length) {
        expect(segs[0].start).toBe(res.merged[0].t);
        expect(segs[segs.length - 1].end).toBe(res.merged[res.merged.length - 1].t);
      }
    });
  }
});

afterAll(() => {
  if (scores.length) console.log(`\nPrecision per scenario (bounds within each scenario's tolerance)\n${formatTable(scores)}\n`);
});
