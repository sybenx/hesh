// Every scenario replayed with new rider and device randomness (SEEDS=n,
// default 6), aggregated. The single-seed scenario test can be tuned into
// passing; this one shows how often things go wrong.
import { describe, expect, it } from 'vitest';
import { processRiderDay } from '../../src/processing/index.js';
import { MIN_IDLE_S, score } from './score.js';
import { fullDay, scenarios } from './synth/scenarios.js';
import { LIFTS, pathLength, terrain } from './synth/world.js';

const SEEDS = Number(process.env.SEEDS ?? 6);

interface Agg {
  days: number;
  lifts: [number, number];
  runs: [number, number];
  idle: [number, number];
  fp: number;
  bounds: [number, number];
  countExact: number;
  names: [number, number];
  vert: number[];
  top: number[];
  fails: string[];
}

const pctOf = ([a, b]: [number, number]) => (b ? `${a}/${b}` : '-');
const q = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
};

describe('robustness', () => {
  it(`${SEEDS} new seeds of every scenario`, { timeout: 600_000 }, () => {
    const agg = new Map<string, Agg>();
    for (let k = 1; k <= SEEDS; k++) {
      for (const sc of scenarios(k)) {
        const res = processRiderDay(sc.points, sc.events, sc.features);
        const s = score(sc, res, 0);
        let a = agg.get(sc.name);
        if (!a) agg.set(sc.name, (a = { days: 0, lifts: [0, 0], runs: [0, 0], idle: [0, 0], fp: 0, bounds: [0, 0], countExact: 0, names: [0, 0], vert: [], top: [], fails: [] }));
        a.days++;
        for (const c of s.checks) {
          const slot = c.truth.type === 'lift' ? a.lifts : c.truth.type === 'run' ? a.runs : a.idle;
          slot[1]++;
          if (c.pred) slot[0]++;
          a.bounds[1]++;
          if (c.boundaryOk) a.bounds[0]++;
          if (!c.pred && c.truth.type !== 'idle') a.fails.push(`k${k} missed ${c.truth.type} ${c.truth.name ?? ''} at ${new Date(c.truth.start).toISOString().slice(11, 19)}`);
        }
        a.fp += s.falsePos.length;
        for (const p of s.falsePos) a.fails.push(`k${k} extra ${p.type} ${p.name ?? ''} at ${new Date(p.start).toISOString().slice(11, 19)}`);
        if (s.travelOnRides > 10) {
          a.fp++;
          a.fails.push(`k${k} walk or hop over ${s.travelOnRides.toFixed(0)} s of runs or lifts`);
        }
        if (s.runs.pred === s.runs.truth) a.countExact++;
        else a.fails.push(`k${k} run count ${s.runs.pred} vs ${s.runs.truth}`);
        a.names[1] += s.names.checked;
        a.names[0] += s.names.ok;
        for (const w of s.names.wrong) a.fails.push(`k${k} name ${w}`);
        if (sc.vertTol !== null && s.vertical.truth > 0) a.vert.push((s.vertical.pred - s.vertical.truth) / s.vertical.truth);
        if (sc.speedTol !== null && s.top.truth > 0) a.top.push((s.top.pred - s.top.truth) / s.top.truth);
      }
    }

    const head = ['scenario', 'days', 'lifts', 'runs', `idle>=${MIN_IDLE_S}s`, 'extra', 'bounds', 'run count', 'names', 'vert err p50/worst', 'top err p50/worst'];
    const rows: string[][] = [];
    const total: Agg = { days: 0, lifts: [0, 0], runs: [0, 0], idle: [0, 0], fp: 0, bounds: [0, 0], countExact: 0, names: [0, 0], vert: [], top: [], fails: [] };
    const worst = (xs: number[]) => xs.reduce((m, x) => (Math.abs(x) > Math.abs(m) ? x : m), 0);
    const pc = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '-');
    for (const [name, a] of agg) {
      rows.push([name, String(a.days), pctOf(a.lifts), pctOf(a.runs), pctOf(a.idle), String(a.fp), pctOf(a.bounds), `${a.countExact}/${a.days}`, pctOf(a.names), `${pc(q(a.vert, 0.5))} / ${pc(worst(a.vert))}`, `${pc(q(a.top, 0.5))} / ${pc(worst(a.top))}`]);
      total.days += a.days;
      for (const key of ['lifts', 'runs', 'idle', 'bounds', 'names'] as const) {
        total[key][0] += a[key][0];
        total[key][1] += a[key][1];
      }
      total.fp += a.fp;
      total.countExact += a.countExact;
      total.vert.push(...a.vert);
      total.top.push(...a.top);
      total.fails.push(...a.fails.map((f) => `${name}: ${f}`));
    }
    rows.push(['TOTAL', String(total.days), pctOf(total.lifts), pctOf(total.runs), pctOf(total.idle), String(total.fp), pctOf(total.bounds), `${total.countExact}/${total.days}`, pctOf(total.names), `${pc(q(total.vert, 0.5))} / ${pc(worst(total.vert))}`, `${pc(q(total.top, 0.5))} / ${pc(worst(total.top))}`]);
    const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
    const line = (r: string[]) => r.map((c, i) => c.padEnd(w[i])).join('  ');
    console.log(`\nRobustness over ${SEEDS} new seeds per scenario\n${[line(head), line(w.map((n) => '-'.repeat(n))), ...rows.map(line)].join('\n')}\n`);
    if (total.fails.length) console.log(`Failures:\n${total.fails.join('\n')}\n`);

    const rate = ([a, b]: [number, number]) => (b ? a / b : 1);
    expect(rate(total.lifts)).toBeGreaterThanOrEqual(0.99);
    expect(rate(total.runs)).toBeGreaterThanOrEqual(0.99);
    expect(total.fp).toBeLessThanOrEqual(Math.ceil(0.01 * (total.lifts[1] + total.runs[1])));
    expect(total.countExact / total.days).toBeGreaterThanOrEqual(0.95);
    expect(rate(total.names)).toBeGreaterThanOrEqual(0.97);
    expect(rate(total.bounds)).toBeGreaterThanOrEqual(0.9);
  });

  // Half the fixes 50 m off, each on its own, as Nessa's phone did on
  // 2026-12-07 (a 2.8 km gondola came out at 5.4 km).
  it(`keeps distance near the truth with fixes jumping 50 m, ${SEEDS} seeds`, { timeout: 600_000 }, () => {
    const lines = new Map(Object.values(LIFTS).map((l) => [l.name, Math.hypot(pathLength(l.pts), terrain(...l.pts[l.pts.length - 1]) - terrain(...l.pts[0]))]));
    const errs: string[] = [];
    for (let k = 1; k <= SEEDS; k++) {
      const sc = fullDay(40 + k, { jitter: 50 });
      const res = processRiderDay(sc.points, sc.events, sc.features);
      const err = (res.stats.distance_m - sc.truthStats.distance) / sc.truthStats.distance;
      if (Math.abs(err) > 0.15) errs.push(`k${k} run distance ${res.stats.distance_m.toFixed(0)} vs ${sc.truthStats.distance.toFixed(0)}`);
      for (const g of res.segments) {
        const L = g.type === 'lift' && g.name ? lines.get(g.name) : undefined;
        if (L !== undefined && g.distance_m > 1.01 * L) errs.push(`k${k} ${g.name} ${g.distance_m.toFixed(0)} m, line ${L.toFixed(0)} m`);
      }
    }
    expect(errs).toEqual([]);
  });
});
