// Runs skied together get one name: the one from whoever's phone saw the run
// best. On 2026-12-07 a phone wandering 30-70 m named a run its rider skied
// with three others "Chair 15" while the others' tracks said otherwise.
import type { ProcSegment, ProcTrail } from './index.js';
import { P } from './params.js';

/** A fix of a rider's day, with its accuracy (assumed where the device gave none). */
export interface GroupFix {
  t: number;
  lat: number;
  lon: number;
  acc: number;
}

export interface RiderRuns {
  segments: ProcSegment[];
  /** Time-sorted. */
  fixes: GroupFix[];
}

/** Each trail by name, in the order first skied (contract 0.9.17). */
export function namedRunsOf(segments: ProcSegment[]): string[] {
  const out: string[] = [];
  for (const s of segments) {
    if (s.type !== 'run') continue;
    const names = s.trails?.length ? s.trails.map((t) => t.name) : [s.name];
    for (const n of names) if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function lowerBound(fixes: GroupFix[], t: number): number {
  let lo = 0;
  let hi = fixes.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (fixes[m].t < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Median accuracy of the fixes in [t0, t1] (NaN: none). */
function accuracyOf(fixes: GroupFix[], t0: number, t1: number): number {
  const accs: number[] = [];
  for (let i = lowerBound(fixes, t0); i < fixes.length && fixes[i].t <= t1; i++) accs.push(fixes[i].acc);
  return median(accs);
}

/** Median distance between two riders over [t0, t1] (m), fix by fix within GROUP_NAME_DT_S. */
function apart(a: GroupFix[], b: GroupFix[], t0: number, t1: number): number {
  const ds: number[] = [];
  let last = -Infinity;
  for (let i = lowerBound(a, t0); i < a.length && a[i].t <= t1; i++) {
    const f = a[i];
    if (f.t - last < P.GROUP_NAME_DT_S * 1000) continue;
    const j = lowerBound(b, f.t);
    let g: GroupFix | null = null;
    for (const k of [j - 1, j]) if (k >= 0 && k < b.length && Math.abs(b[k].t - f.t) <= P.GROUP_NAME_DT_S * 1000 && (!g || Math.abs(b[k].t - f.t) < Math.abs(g.t - f.t))) g = b[k];
    if (!g) continue;
    last = f.t;
    const dy = (g.lat - f.lat) * 111_320;
    const dx = (g.lon - f.lon) * 111_320 * Math.cos((f.lat * Math.PI) / 180);
    ds.push(Math.hypot(dx, dy));
  }
  return ds.length >= 3 ? median(ds) : Infinity;
}

const overlapMs = (a: { start: number; end: number }, b: { start: number; end: number }) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

/**
 * The name a run takes from another rider's runs skied with it: they cover
 * GROUP_NAME_OVERLAP of its time, the two were within GROUP_NAME_NEAR_M of
 * each other, and the other's fixes were clearly better (accuracy at most
 * GROUP_NAME_ACC_RATIO of this rider's). Null: keep its own.
 */
function borrowed(run: ProcSegment, mine: GroupFix[], other: RiderRuns): { segs: ProcSegment[]; acc: number } | null {
  const dur = run.end - run.start;
  if (dur <= 0) return null;
  const segs = other.segments.filter((s) => s.type === 'run' && overlapMs(s, run) > 0);
  let covered = 0;
  for (const s of segs) covered += overlapMs(s, run);
  if (!segs.length || covered < P.GROUP_NAME_OVERLAP * dur) return null;
  const own = accuracyOf(mine, run.start, run.end);
  const theirs = accuracyOf(other.fixes, Math.max(run.start, segs[0].start), Math.min(run.end, segs[segs.length - 1].end));
  if (!(theirs <= P.GROUP_NAME_ACC_RATIO * own)) return null;
  if (!(apart(mine, other.fixes, run.start, run.end) <= P.GROUP_NAME_NEAR_M)) return null;
  return { segs, acc: theirs };
}

/** The trails of the other rider's runs, over this run's time. */
function trailsFrom(run: ProcSegment, segs: ProcSegment[]): ProcTrail[] {
  const out: ProcTrail[] = [];
  for (const s of segs) {
    const ts = s.trails?.length ? s.trails : [{ osm_id: s.osm_id, name: s.name, difficulty: s.difficulty, start: s.start }];
    for (let i = 0; i < ts.length; i++) {
      const t0 = Math.max(ts[i].start, run.start);
      const t1 = Math.min(i + 1 < ts.length ? ts[i + 1].start : s.end, run.end);
      if (t1 <= t0) continue;
      const prev = out[out.length - 1];
      if (prev && prev.name === ts[i].name && prev.osm_id === ts[i].osm_id) continue;
      out.push({ ...ts[i], start: t0 });
    }
  }
  if (out.length) out[0] = { ...out[0], start: run.start };
  return out;
}

/**
 * A rider's segments with each run named as the best-tracked rider who
 * skied it with them named it (see borrowed). Runs no one else tracked
 * better keep their own name.
 */
export function shareRunNames(own: RiderRuns, others: RiderRuns[]): ProcSegment[] {
  return own.segments.map((run) => {
    if (run.type !== 'run') return run;
    let best: { segs: ProcSegment[]; acc: number } | null = null;
    for (const o of others) {
      const b = borrowed(run, own.fixes, o);
      if (b && (!best || b.acc < best.acc)) best = b;
    }
    if (!best) return run;
    const trails = trailsFrom(run, best.segs);
    const names: string[] = [];
    for (const t of trails) if (t.name && !names.includes(t.name)) names.push(t.name);
    // The run they share most of time with says which trail it was mainly.
    const main = best.segs.reduce((m, s) => (overlapMs(s, run) > overlapMs(m, run) ? s : m));
    if (!names.length && !main.name) return run;
    return { ...run, name: names.length ? names.join(', then ') : main.name, osm_id: main.osm_id, difficulty: main.difficulty, trails };
  });
}

/** Do two riders' segment lists name their runs the same? */
export function sameNames(a: ProcSegment[], b: ProcSegment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].osm_id !== b[i].osm_id) return false;
    if (JSON.stringify(a[i].trails ?? null) !== JSON.stringify(b[i].trails ?? null)) return false;
  }
  return true;
}
