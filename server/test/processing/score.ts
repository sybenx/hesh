// Compares processing output against a scenario's ground truth.
import type { ProcResult, ProcSegment } from '../../src/processing/index.js';
import type { TruthSeg } from './synth/rider.js';
import type { Scenario } from './synth/scenarios.js';

/** Idle shorter than this is not scored either way (a short wait may fold into a run). */
export const MIN_IDLE_S = 60;

/**
 * A walk that starts where a run ends (or ends where one begins) may share
 * this much of its edge with it: the scripted run's last seconds are the
 * slow run-out to a stop, which is where a walk off the slope begins, and
 * the 5 s grid rounds both ends. What lies deeper in a run or ride counts.
 */
const TRAVEL_EDGE_S = 10;

export interface SegCheck {
  truth: TruthSeg;
  pred: ProcSegment | null;
  iou: number;
  dStart: number;
  dEnd: number;
  boundaryOk: boolean;
  nameOk: boolean | null;
}

export interface Score {
  name: string;
  points: number;
  expected: number;
  predicted: number;
  matched: number;
  boundaryOk: number;
  falsePos: ProcSegment[];
  missed: TruthSeg[];
  timeAcc: number;
  names: { checked: number; ok: number; wrong: string[] };
  runs: { truth: number; pred: number };
  vertical: { truth: number; pred: number };
  distance: { truth: number; pred: number };
  top: { truth: number; pred: number };
  air: { truth: number | null; pred: number | null };
  checks: SegCheck[];
  /** Seconds of predicted walk or hop that fall in a truth run or lift ride, bar its first and last TRAVEL_EDGE_S. */
  travelOnRides: number;
  ms: number;
}

/**
 * Walks and hops (0.9.4) are scored as idle here: the scripted walks are
 * short ones around a base area, and walks and hops have their own tests in
 * unit.test.ts. What is checked is that none of them takes time from a run
 * or a lift ride (`travelOnRides`).
 */
function travelAsIdle(segs: ProcSegment[]): ProcSegment[] {
  const out: ProcSegment[] = [];
  for (const g of segs) {
    const s = g.type === 'walk' || g.type === 'hop' ? { ...g, type: 'idle' as const, name: null, osm_id: null } : g;
    const last = out[out.length - 1];
    if (last && last.type === 'idle' && s.type === 'idle') out[out.length - 1] = { ...last, end: s.end };
    else out.push(s);
  }
  return out;
}

const dur = (s: { start: number; end: number }) => Math.max(1, s.end - s.start);
const overlap = (a: { start: number; end: number }, b: { start: number; end: number }) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

export function score(sc: Scenario, raw: ProcResult, ms: number): Score {
  const tol = sc.tolS * 1000;
  let travelOnRides = 0;
  for (const p of raw.segments) {
    if (p.type !== 'walk' && p.type !== 'hop') continue;
    for (const t of sc.truth) {
      if (t.type !== 'run' && t.type !== 'lift') continue;
      travelOnRides += overlap({ start: t.start + TRAVEL_EDGE_S * 1000, end: t.end - TRAVEL_EDGE_S * 1000 }, p) / 1000;
    }
  }
  const res: ProcResult = { ...raw, segments: travelAsIdle(raw.segments) };
  // Only what the data covers can be judged.
  const ts = sc.points.map((p) => p.t);
  const t0 = Math.min(...ts);
  const t1 = Math.max(...ts);
  sc = { ...sc, truth: sc.truth.filter((t) => t.end > t0 && t.start < t1).map((t) => ({ ...t, start: Math.max(t.start, t0), end: Math.min(t.end, t1) })) };
  const scored = sc.truth.filter((t) => t.type !== 'idle' || dur(t) >= MIN_IDLE_S * 1000);
  const checks: SegCheck[] = [];
  for (const t of scored) {
    let best: ProcSegment | null = null;
    let bestOv = 0;
    for (const p of res.segments) {
      if (p.type !== t.type) continue;
      const ov = overlap(t, p);
      if (ov > bestOv) {
        bestOv = ov;
        best = p;
      }
    }
    const iou = best ? bestOv / (Math.max(t.end, best.end) - Math.min(t.start, best.start)) : 0;
    const matched = !!best && iou >= 0.5;
    const dStart = best ? (best.start - t.start) / 1000 : NaN;
    const dEnd = best ? (best.end - t.end) / 1000 : NaN;
    const nameOk = matched && t.type !== 'idle' && t.name !== undefined ? best!.name === t.name : null;
    checks.push({
      truth: t,
      pred: matched ? best : null,
      iou,
      dStart,
      dEnd,
      boundaryOk: matched && Math.abs(dStart * 1000) <= tol && Math.abs(dEnd * 1000) <= tol,
      nameOk,
    });
  }
  const falsePos = res.segments.filter((p) => {
    if (p.type === 'idle') return false;
    let best = 0;
    for (const t of sc.truth) if (t.type === p.type) best = Math.max(best, overlap(t, p));
    return best < 0.3 * dur(p);
  });

  // Time accuracy at 1 s resolution over the truth's span.
  let ok = 0;
  let total = 0;
  if (sc.truth.length) {
    const t0 = sc.truth[0].start;
    const t1 = sc.truth[sc.truth.length - 1].end;
    let ti = 0;
    let pi = 0;
    for (let t = t0; t <= t1; t += 1000) {
      while (ti + 1 < sc.truth.length && sc.truth[ti].end < t) ti++;
      while (pi + 1 < res.segments.length && res.segments[pi].end < t) pi++;
      const tt = sc.truth[ti];
      const pp = res.segments[pi];
      if (!pp) continue;
      total++;
      if (tt.type === pp.type) ok++;
    }
  }
  const named = checks.filter((c) => c.nameOk !== null);
  return {
    name: sc.name,
    points: sc.points.length,
    expected: checks.length,
    predicted: res.segments.filter((p) => p.type !== 'idle' || dur(p) >= MIN_IDLE_S * 1000).length,
    matched: checks.filter((c) => c.pred).length,
    boundaryOk: checks.filter((c) => c.boundaryOk).length,
    falsePos,
    missed: checks.filter((c) => !c.pred).map((c) => c.truth),
    timeAcc: total ? ok / total : 0,
    names: {
      checked: named.length,
      ok: named.filter((c) => c.nameOk).length,
      wrong: named.filter((c) => !c.nameOk).map((c) => `${c.truth.name ?? 'null'} -> ${c.pred?.name ?? 'null'}`),
    },
    runs: { truth: sc.truthStats.runs, pred: res.stats.run_count },
    vertical: { truth: sc.truthStats.vertical, pred: res.stats.vertical_m },
    distance: { truth: sc.truthStats.distance, pred: res.stats.distance_m },
    top: { truth: sc.truthStats.topSpeed, pred: res.stats.top_speed_mps },
    air: { truth: sc.truthStats.biggestAir, pred: res.stats.biggest_air_ms },
    checks,
    travelOnRides,
    ms,
  };
}

const pct = (pred: number, truth: number) => (truth ? `${(((pred - truth) / truth) * 100).toFixed(1)}%` : '-');

export function formatTable(scores: Score[]): string {
  const head = ['scenario', 'fixes', 'segs', 'matched', 'bounds', 'FP', 'time', 'names', 'runs', 'vertical m (err)', 'distance m (err)', 'top m/s (err)', 'air', 'ms'];
  const rows = scores.map((s) => [
    s.name,
    String(s.points),
    `${s.expected}/${s.predicted}`,
    `${s.matched}/${s.expected}`,
    `${s.boundaryOk}/${s.expected}`,
    String(s.falsePos.length),
    `${(s.timeAcc * 100).toFixed(1)}%`,
    s.names.checked ? `${s.names.ok}/${s.names.checked}` : '-',
    `${s.runs.pred}/${s.runs.truth}`,
    `${s.vertical.pred.toFixed(0)}/${s.vertical.truth.toFixed(0)} (${pct(s.vertical.pred, s.vertical.truth)})`,
    `${s.distance.pred.toFixed(0)}/${s.distance.truth.toFixed(0)} (${pct(s.distance.pred, s.distance.truth)})`,
    `${s.top.pred.toFixed(1)}/${s.top.truth.toFixed(1)} (${pct(s.top.pred, s.top.truth)})`,
    `${s.air.pred ?? '-'}/${s.air.truth ?? '-'}`,
    String(s.ms),
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(w[i])).join('  ');
  return [line(head), line(w.map((n) => '-'.repeat(n))), ...rows.map(line)].join('\n');
}

/** One line per scored segment, for digging into a scenario. */
export function formatChecks(s: Score): string {
  return s.checks
    .map((c) => {
      const t = c.truth;
      const tag = c.pred ? (c.boundaryOk ? 'ok ' : 'BND') : 'MISS';
      const name = t.type === 'idle' ? '' : ` ${t.name ?? 'null'}${c.pred && c.pred.name !== t.name ? ` -> ${c.pred.name}` : ''}`;
      return `${tag} ${t.type.padEnd(4)} ${((t.end - t.start) / 1000).toFixed(0).padStart(5)}s  start ${fmt(c.dStart)} end ${fmt(c.dEnd)} iou ${c.iou.toFixed(2)}${name}`;
    })
    .join('\n');
}

function fmt(v: number): string {
  return Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(0)}s`.padStart(6) : '     -';
}
