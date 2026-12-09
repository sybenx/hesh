// Moments (contract 0.9.8): the few things worth watching in a ride day,
// found from each rider's processed runs, lifts, jumps and track. Detection
// (findMoments) and settling against what was stored before (settleMoments:
// stable ids, which ones get a card) are pure; the Moments class reads the
// day from the database, stores the result and sends new ones live.
//
// Hooks for later steps: the stream's `moment` event (and `hub.listen`) is
// where phone alerts (step 9) attach, sending only `feed` moments; the web
// keeps every moment of the shown day in its store for the camera (step 10),
// the Everyone timeline's marks (step 3) and the TV (step 12).
import { createHash } from 'node:crypto';
import type { DB } from './db.js';
import type { Hub } from './hub.js';
import type { Moment, Tunables } from './contract.js';
import { haversine } from './processing/geo.js';
import { P } from './processing/params.js';
import type { Store } from './store.js';

export type MomentKind = Moment['kind'];
export type MomentTunables = Required<Pick<Tunables,
  | 'moment_gap_s' | 'moment_live_s' | 'moment_air_min_ms' | 'moment_after_runs' | 'moment_speed_gain_mps'
  | 'moment_made_it_down_m' | 'moment_made_it_down_max_mps' | 'moment_together_m' | 'moment_together_lag_s'
  | 'moment_wait_min_s' | 'moment_meet_m' | 'moment_apart_m' | 'moment_apart_min'
  | 'moment_vertical_step_m' | 'moment_runs_step' | 'moment_days_step'
  | 'moment_wreck_hit_mps2' | 'moment_wreck_from_mps' | 'moment_wreck_stop_mps'>>;

export interface MSeg {
  type: string; start: number; end: number; name: string | null; difficulty: string | null; vertical_m: number; top_speed_mps: number;
  /** a run's trails in order, as stored (JSON, 0.9.17); null when unknown */
  trails?: string | null;
}
export interface MTrack { t: number[]; lat: number[]; lon: number[]; spd: Array<number | null> }

/** One rider's day, as detection needs it. */
export interface MomentRider {
  id: string;
  /** in time order */
  segments: MSeg[];
  jumps: Array<{ t: number; airtime_ms: number }>;
  /** hard jolts from the raw motion files (0.9.23), in time order; m/s² */
  jolts?: Array<{ t: number; peak: number }>;
  /** merged track, in time order */
  track: MTrack;
  /** run difficulties ridden on earlier days */
  priorDifficulties: string[];
  /** runs on earlier days */
  priorRuns: number;
  /** ride days (days with a run) before this one */
  priorDays: number;
}

/** A moment before it has an id or a place in the feed. */
export type MomentDraft = Omit<Moment, 'id' | 'feed'>;

/** Which kinds can make a card, and which one wins when several are close together. */
const FEED_RANK: Partial<Record<MomentKind, number>> = { air: 6, first: 5, made_it_down: 4, met_up: 3, top_speed: 2, milestone: 1 };

/** Difficulties that make a first, by OSM piste:difficulty. */
const FIRST_OF = new Set(['intermediate', 'advanced', 'expert', 'freeride', 'extreme']);

/** A run's end this recent with nothing after it may still be going on: its moments wait. */
const SETTLED_MS = 5 * 60_000;
/** Air replays a little before and after the jump. */
const AIR_BEFORE_MS = 20_000;
const AIR_AFTER_MS = 10_000;
/** Riding together: compare positions this often, and count it when most samples agree. */
const TOGETHER_STEP_MS = 10_000;
const TOGETHER_SHARE = 0.6;
/** Met up: positions every this often; a gap in a track longer than this leaves its position unknown. */
const MEET_STEP_MS = 15_000;
const POS_GAP_MS = 120_000;
/** Wrecks (0.9.23): jolts this close together are one; going this fast in the window before; stopped from/to this long after. */
const WRECK_JOIN_MS = 8_000;
const WRECK_BEFORE_MS = 8_000;
const WRECK_STOP_FROM_MS = 3_000;
const WRECK_STOP_TO_MS = 10_000;
/** A wreck replays a little before and after it. */
const WRECK_REPLAY_BEFORE_MS = 10_000;
const WRECK_REPLAY_AFTER_MS = 20_000;
/** Same moment again on reprocessing, or the same moment for riders together: this close in time. */
const SAME_MS = 90_000;

export function findMoments(riders: MomentRider[], tun: MomentTunables, now: number): MomentDraft[] {
  const out: MomentDraft[] = [];
  const runsOf = new Map<string, MSeg[]>();
  for (const r of riders) runsOf.set(r.id, settledRuns(r, now));

  for (const r of riders) {
    const runs = runsOf.get(r.id)!;
    out.push(...airs(r, tun));
    out.push(...topSpeeds(r, runs, tun));
    out.push(...firsts(r, runs, tun));
    out.push(...madeItDown(r, runs, tun));
    out.push(...milestones(r, runs, tun));
    out.push(...wrecks(r, tun));
  }
  const pairs = togetherPairs(riders, runsOf, tun);
  out.push(...together(pairs));
  out.push(...waiting(riders, pairs, tun));
  out.push(...metUp(riders, tun));

  const merged = mergeShared(out);
  const byId = new Map(riders.map((r) => [r.id, r]));
  for (const m of merged) {
    const p = posAt(byId.get(m.rider_ids[0])!.track, m.t, 60_000);
    m.lat = p ? round6(p[0]) : null;
    m.lon = p ? round6(p[1]) : null;
  }
  return merged.sort((a, b) => a.t - b.t || a.kind.localeCompare(b.kind));
}

/** Runs whose end is final: followed by another segment, or long enough ago. */
function settledRuns(r: MomentRider, now: number): MSeg[] {
  const segs = r.segments;
  return segs.filter((s, i) => s.type === 'run' && s.end > s.start && (i < segs.length - 1 || now - s.end >= SETTLED_MS));
}

function draft(kind: MomentKind, riderIds: string[], t: number, start: number, end: number, place: string | null, what: string | null, value: number | null): MomentDraft {
  return { kind, t, start, end, rider_ids: riderIds, lat: null, lon: null, place, what, value };
}

// ---------------------------------------------------------------- one rider

function airs(r: MomentRider, tun: MomentTunables): MomentDraft[] {
  const out: MomentDraft[] = [];
  for (const j of r.jumps) {
    if (!(j.airtime_ms >= tun.moment_air_min_ms && j.airtime_ms <= P.AIR_MAX_MS)) continue;
    // On a run (a hop or walk at that instant never counts: flat snow).
    const at = r.segments.find((s) => j.t >= s.start && j.t <= s.end);
    if (at && (at.type === 'hop' || at.type === 'walk' || at.type === 'lift')) continue;
    const run = at ?? r.segments.find((s) => s.type === 'run' && j.t >= s.start - P.AIR_SLACK_MS && j.t <= s.end + P.AIR_SLACK_MS);
    if (!run) continue;
    out.push(draft('air', [r.id], j.t, Math.max(run.start, j.t - AIR_BEFORE_MS), Math.min(Math.max(run.end, j.t), j.t + AIR_AFTER_MS), run.name, null, Math.round(j.airtime_ms)));
  }
  return out;
}

/**
 * A hard jolt while moving, and then stopped: a fall. Jolts less than
 * WRECK_JOIN_MS apart are one (going down, then struggling up), timed by the
 * first and sized by the hardest. Speeds come from the track; without fixes
 * before and after there is no telling, so no wreck. Never on a lift.
 */
function wrecks(r: MomentRider, tun: MomentTunables): MomentDraft[] {
  const out: MomentDraft[] = [];
  const hits = (r.jolts ?? []).filter((j) => j.peak >= tun.moment_wreck_hit_mps2);
  const groups: Array<{ t: number; last: number; peak: number }> = [];
  for (const j of hits) {
    const g = groups[groups.length - 1];
    if (g && j.t - g.last < WRECK_JOIN_MS) { g.last = j.t; g.peak = Math.max(g.peak, j.peak); } else groups.push({ t: j.t, last: j.t, peak: j.peak });
  }
  for (const g of groups) {
    const before = speeds(r.track, g.t - WRECK_BEFORE_MS, g.t);
    const after = speeds(r.track, g.t + WRECK_STOP_FROM_MS, g.t + WRECK_STOP_TO_MS);
    if (!before.length || !after.length) continue;
    if (Math.max(...before) < tun.moment_wreck_from_mps || Math.max(...after) >= tun.moment_wreck_stop_mps) continue;
    const at = r.segments.find((s) => g.t >= s.start && g.t <= s.end);
    if (at?.type === 'lift') continue;
    const run = at?.type === 'run' ? at : r.segments.find((s) => s.type === 'run' && g.t >= s.start - 60_000 && g.t <= s.end + 60_000);
    out.push(draft('wreck', [r.id], g.t, g.t - WRECK_REPLAY_BEFORE_MS, g.t + WRECK_REPLAY_AFTER_MS, run ? trailAt(run, g.t) : null, null, Math.round(g.peak * 10) / 10));
  }
  return out;
}

/** The trail a run was on at t (its last one started by then), else the run's name. */
function trailAt(run: MSeg, t: number): string | null {
  let list: Array<{ name?: string | null; start?: number }> = [];
  try { list = run.trails ? JSON.parse(run.trails) : []; } catch { /* the run's name will do */ }
  let name: string | null = null;
  for (const tr of list) if (typeof tr.start === 'number' && tr.start <= t && tr.name) name = tr.name;
  return name ?? list.find((tr) => tr.name)?.name ?? run.name;
}

/** The track's speeds between t0 and t1. */
function speeds(tr: MTrack, t0: number, t1: number): number[] {
  const out: number[] = [];
  for (let i = lowerBound(tr.t, t0); i < tr.t.length && tr.t[i] <= t1; i++) {
    const v = tr.spd[i];
    if (v !== null && v !== undefined) out.push(v);
  }
  return out;
}

function topSpeeds(r: MomentRider, runs: MSeg[], tun: MomentTunables): MomentDraft[] {
  const out: MomentDraft[] = [];
  let best = 0;
  runs.forEach((run, i) => {
    if (i >= tun.moment_after_runs && run.top_speed_mps >= best + tun.moment_speed_gain_mps) {
      out.push(draft('top_speed', [r.id], fastestAt(r.track, run), run.start, run.end, run.name, null, run.top_speed_mps));
    }
    best = Math.max(best, run.top_speed_mps);
  });
  return out;
}

function firsts(r: MomentRider, runs: MSeg[], tun: MomentTunables): MomentDraft[] {
  const out: MomentDraft[] = [];
  const seen = new Set(r.priorDifficulties);
  let count = r.priorRuns;
  for (const run of runs) {
    const d = run.difficulty;
    if (d && FIRST_OF.has(d) && !seen.has(d) && count >= tun.moment_after_runs) {
      out.push(draft('first', [r.id], run.end, run.start, run.end, run.name, d, null));
    }
    if (d) seen.add(d);
    count++;
  }
  return out;
}

function madeItDown(r: MomentRider, runs: MSeg[], tun: MomentTunables): MomentDraft[] {
  return runs
    .filter((run) => run.vertical_m >= tun.moment_made_it_down_m && run.top_speed_mps < tun.moment_made_it_down_max_mps)
    .map((run) => draft('made_it_down', [r.id], run.end, run.start, run.end, run.name, null, Math.round(run.vertical_m)));
}

function milestones(r: MomentRider, runs: MSeg[], tun: MomentTunables): MomentDraft[] {
  const out: MomentDraft[] = [];
  const step = tun.moment_vertical_step_m;
  let down = 0;
  runs.forEach((run, i) => {
    const v = Math.max(0, run.vertical_m);
    if (step > 0 && v > 0) {
      for (let k = Math.floor(down / step) + 1; k * step <= down + v; k++) {
        const t = Math.round(run.start + ((k * step - down) / v) * (run.end - run.start));
        out.push(draft('milestone', [r.id], t, run.start, run.end, run.name, 'vertical', k * step));
      }
    }
    down += v;
    const n = i + 1;
    if (tun.moment_runs_step > 0 && n % tun.moment_runs_step === 0) {
      out.push(draft('milestone', [r.id], run.end, run.start, run.end, run.name, 'runs', n));
    }
  });
  const days = r.priorDays + 1;
  // A day counts once it has a run (the day's first).
  const first = r.segments.find((s) => s.type === 'run' && s.end > s.start);
  if (first && tun.moment_days_step > 0 && days % tun.moment_days_step === 0) {
    out.push(draft('milestone', [r.id], first.start, first.start, first.end, first.name, 'days', days));
  }
  return out;
}

/** When the run's top speed happened: the fastest fix, or between the two fixes farthest apart for their time. */
function fastestAt(track: MTrack, run: MSeg): number {
  const i0 = lowerBound(track.t, run.start);
  const i1 = lowerBound(track.t, run.end + 1);
  let bestT = Math.round((run.start + run.end) / 2);
  let best = -1;
  for (let i = i0; i < i1; i++) {
    const s = track.spd[i];
    if (s != null && s > best) { best = s; bestT = track.t[i]; }
  }
  if (best >= 0) return bestT;
  for (let i = i0 + 1; i < i1; i++) {
    const dt = (track.t[i] - track.t[i - 1]) / 1000;
    if (dt < 1) continue;
    const v = haversine(track.lat[i - 1], track.lon[i - 1], track.lat[i], track.lon[i]) / dt;
    if (v > best) { best = v; bestT = Math.round((track.t[i] + track.t[i - 1]) / 2); }
  }
  return bestT;
}

// ---------------------------------------------------------------- riders together

interface Pair { a: string; b: string; ra: MSeg; rb: MSeg }

/** Runs two riders rode together: overlapping, and close to where the other was within the lag, for most of it. */
function togetherPairs(riders: MomentRider[], runsOf: Map<string, MSeg[]>, tun: MomentTunables): Pair[] {
  const out: Pair[] = [];
  const lag = tun.moment_together_lag_s * 1000;
  for (let i = 0; i < riders.length; i++) {
    for (let j = i + 1; j < riders.length; j++) {
      const A = riders[i], B = riders[j];
      for (const ra of runsOf.get(A.id)!) {
        for (const rb of runsOf.get(B.id)!) {
          const s = Math.max(ra.start, rb.start), e = Math.min(ra.end, rb.end);
          const shorter = Math.min(ra.end - ra.start, rb.end - rb.start);
          if (e - s < Math.max(60_000, shorter / 2)) continue;
          let n = 0, hit = 0;
          for (let t = s; t <= e; t += TOGETHER_STEP_MS) {
            const p = posAt(A.track, t, 30_000);
            if (!p) continue;
            n++;
            if (nearWithin(B.track, p, t - lag, t + lag, tun.moment_together_m)) hit++;
          }
          if (n >= 3 && hit / n >= TOGETHER_SHARE) out.push({ a: A.id, b: B.id, ra, rb });
        }
      }
    }
  }
  return out;
}

/** One moment per run ridden together, with everyone on it. */
function together(pairs: Pair[]): MomentDraft[] {
  // Join pairs that share a rider's run into groups.
  type G = { runs: Map<string, MSeg> };
  const groups: G[] = [];
  for (const p of pairs) {
    const hit = groups.filter((g) => g.runs.get(p.a) === p.ra || g.runs.get(p.b) === p.rb);
    let g: G;
    if (!hit.length) { g = { runs: new Map() }; groups.push(g); }
    else {
      g = hit[0];
      for (const o of hit.slice(1)) { for (const [k, v] of o.runs) if (!g.runs.has(k)) g.runs.set(k, v); groups.splice(groups.indexOf(o), 1); }
    }
    if (!g.runs.has(p.a)) g.runs.set(p.a, p.ra);
    if (!g.runs.has(p.b)) g.runs.set(p.b, p.rb);
  }
  const laps = new Map<string, number>();
  return groups
    .map((g) => {
      const list = [...g.runs.entries()].sort((x, y) => x[1].end - y[1].end);
      return { list, end: list[list.length - 1][1].end };
    })
    .sort((x, y) => x.end - y.end)
    .map(({ list, end }) => {
      const ids = list.map(([id]) => id);
      const key = [...ids].sort().join('|');
      const lap = (laps.get(key) ?? 0) + 1;
      laps.set(key, lap);
      const name = list.map(([, s]) => s.name).find((n) => !!n) ?? null;
      return draft('together', ids, end, Math.min(...list.map(([, s]) => s.start)), end, name, null, lap);
    });
}

/** At the bottom of a run ridden together, the first down staying put for the one still coming. */
function waiting(riders: MomentRider[], pairs: Pair[], tun: MomentTunables): MomentDraft[] {
  const out: MomentDraft[] = [];
  const segsOf = new Map(riders.map((r) => [r.id, r.segments]));
  for (const p of pairs) {
    const [first, firstRun, second, secondRun] = p.ra.end <= p.rb.end ? [p.a, p.ra, p.b, p.rb] : [p.b, p.rb, p.a, p.ra];
    const wait = secondRun.end - firstRun.end;
    if (wait < tun.moment_wait_min_s * 1000) continue;
    // Stayed: no run or lift started before the other got down.
    const moved = segsOf.get(first)!.some((s) => (s.type === 'run' || s.type === 'lift') && s.start >= firstRun.end && s.start < secondRun.end - 15_000);
    if (moved) continue;
    out.push(draft('waiting', [first, second], firstRun.end, firstRun.end, secondRun.end, firstRun.name ?? secondRun.name, null, wait));
  }
  return out;
}

/** Riders far apart for a while who end up in the same place. */
function metUp(riders: MomentRider[], tun: MomentTunables): MomentDraft[] {
  const out: MomentDraft[] = [];
  const apartNeed = tun.moment_apart_min * 60_000;
  for (let i = 0; i < riders.length; i++) {
    for (let j = i + 1; j < riders.length; j++) {
      const A = riders[i], B = riders[j];
      if (A.track.t.length < 2 || B.track.t.length < 2) continue;
      const s = Math.max(A.track.t[0], B.track.t[0]);
      const e = Math.min(A.track.t[A.track.t.length - 1], B.track.t[B.track.t.length - 1]);
      let apart = 0;
      let apartFrom: number | null = null;
      for (let t = s; t <= e; t += MEET_STEP_MS) {
        const pa = posAt(A.track, t, POS_GAP_MS), pb = posAt(B.track, t, POS_GAP_MS);
        if (!pa || !pb) continue;
        const d = haversine(pa[0], pa[1], pb[0], pb[1]);
        if (d >= tun.moment_apart_m) {
          apart += MEET_STEP_MS;
          apartFrom ??= t;
        } else if (d <= tun.moment_meet_m) {
          if (apart >= apartNeed && apartFrom !== null) {
            out.push(draft('met_up', [A.id, B.id], t, Math.max(s, t - 90_000), Math.min(e, t + 15_000), nextPlace(A, t) ?? nextPlace(B, t), null, t - apartFrom));
          }
          apart = 0;
          apartFrom = null;
        }
      }
    }
  }
  return out;
}

/** The run or lift a rider is on at t, or the next one within 10 minutes. */
function nextPlace(r: MomentRider, t: number): string | null {
  const s = r.segments.find((g) => (g.type === 'run' || g.type === 'lift') && g.end >= t && g.start <= t + 10 * 60_000 && !!g.name);
  return s?.name ?? null;
}

// ---------------------------------------------------------------- merging

/**
 * The same moment for several riders on the same run at the same time
 * (two riders' first blue run, ridden together) becomes one.
 */
function mergeShared(list: MomentDraft[]): MomentDraft[] {
  const out: MomentDraft[] = [];
  const shareable = new Set<MomentKind>(['first', 'made_it_down', 'milestone']);
  for (const m of [...list].sort((a, b) => a.t - b.t)) {
    // Firsts and made it down: the same run at overlapping times. Milestones: the same number at about the same time.
    const twin = shareable.has(m.kind) && out.find((o) => o.kind === m.kind && o.what === m.what && o.place === m.place
      && (m.kind === 'milestone' ? o.value === m.value && Math.abs(o.t - m.t) <= SAME_MS : o.start < m.end && m.start < o.end)
      && !m.rider_ids.some((id) => o.rider_ids.includes(id)));
    if (!twin) { out.push({ ...m, rider_ids: [...m.rider_ids] }); continue; }
    twin.rider_ids.push(...m.rider_ids);
    twin.t = Math.max(twin.t, m.t);
    twin.start = Math.min(twin.start, m.start);
    twin.end = Math.max(twin.end, m.end);
    if (m.kind === 'made_it_down' && m.value !== null && (twin.value === null || m.value > twin.value)) twin.value = m.value;
  }
  return out;
}

// ---------------------------------------------------------------- settling

/**
 * Gives each draft an id and a feed flag. A draft matching a stored moment
 * (same kind, what and riders, about the same time) keeps its id and flag,
 * so a card shown stays shown and nothing arrives twice. New ones get the
 * feed when it has room: at most one card per `moment_gap_s`, the most
 * important first.
 */
export function settleMoments(drafts: MomentDraft[], stored: Moment[], tun: Pick<MomentTunables, 'moment_gap_s'>): { moments: Moment[]; added: Moment[] } {
  const left = [...stored];
  const out: Moment[] = [];
  const fresh: Moment[] = [];
  for (const d of drafts) {
    const key = riderKey(d.rider_ids);
    let bi = -1;
    for (let i = 0; i < left.length; i++) {
      const s = left[i];
      if (s.kind !== d.kind || s.what !== d.what || riderKey(s.rider_ids) !== key) continue;
      if (d.kind === 'milestone' && s.value !== d.value) continue;
      if (Math.abs(s.t - d.t) > SAME_MS) continue;
      if (bi < 0 || Math.abs(s.t - d.t) < Math.abs(left[bi].t - d.t)) bi = i;
    }
    if (bi >= 0) {
      const s = left.splice(bi, 1)[0];
      out.push({ ...d, id: s.id, feed: s.feed });
    } else {
      const m: Moment = { ...d, id: momentId(d), feed: false };
      out.push(m);
      fresh.push(m);
    }
  }
  const gap = tun.moment_gap_s * 1000;
  const ranked = fresh.filter((m) => FEED_RANK[m.kind] !== undefined)
    // Same kind close together (two riders' new top speeds on one run): the bigger one.
    .sort((a, b) => (FEED_RANK[b.kind] ?? 0) - (FEED_RANK[a.kind] ?? 0)
      || (a.kind === b.kind && Math.abs(a.t - b.t) < gap ? (b.value ?? 0) - (a.value ?? 0) : 0) || a.t - b.t);
  for (const m of ranked) {
    if (out.some((o) => o.feed && Math.abs(o.t - m.t) < gap)) continue;
    m.feed = true;
  }
  // Ids are unique within a day even if two drafts hash alike.
  const ids = new Set<string>();
  for (const m of out) {
    while (ids.has(m.id)) m.id = momentId({ ...m, t: m.t + 1 });
    ids.add(m.id);
  }
  return { moments: out.sort((a, b) => a.t - b.t || a.kind.localeCompare(b.kind)), added: fresh };
}

function riderKey(ids: string[]): string {
  return [...ids].sort().join('|');
}

/** A UUID made from what the moment is, so the same moment found twice from scratch gets the same id. */
function momentId(d: Pick<MomentDraft, 'kind' | 'what' | 'rider_ids' | 't'>): string {
  const h = createHash('sha1').update(`${d.kind}|${d.what ?? ''}|${riderKey(d.rider_ids)}|${d.t}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ---------------------------------------------------------------- tracks

function lowerBound(a: number[], t: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Position at t, interpolated between the fixes around it when they are at most maxGap apart (or the nearest fix within maxGap/2). */
function posAt(tr: MTrack, t: number, maxGap: number): [number, number] | null {
  const n = tr.t.length;
  if (!n) return null;
  const i = lowerBound(tr.t, t);
  if (i < n && tr.t[i] === t) return [tr.lat[i], tr.lon[i]];
  if (i > 0 && i < n && tr.t[i] - tr.t[i - 1] <= maxGap) {
    const w = (t - tr.t[i - 1]) / (tr.t[i] - tr.t[i - 1]);
    return [tr.lat[i - 1] + w * (tr.lat[i] - tr.lat[i - 1]), tr.lon[i - 1] + w * (tr.lon[i] - tr.lon[i - 1])];
  }
  const near = i >= n ? n - 1 : i === 0 ? 0 : t - tr.t[i - 1] <= tr.t[i] - t ? i - 1 : i;
  return Math.abs(tr.t[near] - t) <= maxGap / 2 ? [tr.lat[near], tr.lon[near]] : null;
}

/** Was the track within `dist` of p at some fix between t0 and t1? */
function nearWithin(tr: MTrack, p: [number, number], t0: number, t1: number, dist: number): boolean {
  for (let i = lowerBound(tr.t, t0); i < tr.t.length && tr.t[i] <= t1; i++) {
    if (haversine(p[0], p[1], tr.lat[i], tr.lon[i]) <= dist) return true;
  }
  return false;
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

// ---------------------------------------------------------------- storage

interface MomentRow { id: string; kind: string; t: number; start: number; end: number; rider_ids: string; lat: number | null; lon: number | null; place: string | null; what: string | null; value: number | null; feed: number }

function fromRow(r: MomentRow): Moment {
  return {
    id: r.id, kind: r.kind as MomentKind, t: r.t, start: r.start, end: r.end, rider_ids: JSON.parse(r.rider_ids) as string[],
    lat: r.lat, lon: r.lon, place: r.place, what: r.what, value: r.value, feed: r.feed === 1,
  };
}

/** A day's stored moments, in time order. */
export function dayMoments(db: DB, tripId: string, day: string): Moment[] {
  return (db.prepare('SELECT * FROM moments WHERE trip_id = ? AND day = ? ORDER BY t, kind').all(tripId, day) as MomentRow[]).map(fromRow);
}

export class Moments {
  constructor(private db: DB, private store: Store, private hub: Hub, private log: { error: (o: object, msg: string) => void }) {}

  /**
   * Finds the day's moments again from what is stored now, keeps the ones
   * already known, and sends the new recent ones live. Never throws.
   */
  refresh(tripId: string, day: string, now = Date.now()): Moment[] {
    try {
      const trip = this.store.getTrip(tripId);
      const group = trip ? this.store.getGroup(trip.group_id) : undefined;
      if (!trip || !group) {
        this.db.prepare('DELETE FROM moments WHERE trip_id = ? AND day = ?').run(tripId, day);
        return [];
      }
      const tun = this.store.tunables(group);
      const riders = this.load(tripId, day);
      const stored = dayMoments(this.db, tripId, day);
      const { moments, added } = settleMoments(findMoments(riders, tun, now), stored, tun);
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM moments WHERE trip_id = ? AND day = ?').run(tripId, day);
        const ins = this.db.prepare(
          `INSERT INTO moments (id, trip_id, day, kind, t, start, "end", rider_ids, lat, lon, place, what, value, feed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const m of moments) ins.run(m.id, tripId, day, m.kind, m.t, m.start, m.end, JSON.stringify(m.rider_ids), m.lat, m.lon, m.place, m.what, m.value, m.feed ? 1 : 0);
      })();
      // Only what just happened goes out live; a day processed again keeps its moments to itself.
      for (const m of added) {
        if (m.t >= now - tun.moment_live_s * 1000) this.hub.broadcast(group.id, { type: 'moment', moment: m, trip_id: tripId, date: day });
      }
      return moments;
    } catch (err) {
      // Moments never get in the way of the day itself.
      this.log.error({ err, tripId, day }, 'finding moments failed');
      return [];
    }
  }

  private load(tripId: string, day: string): MomentRider[] {
    const ids = (this.db.prepare('SELECT DISTINCT rider_id FROM segments WHERE trip_id = ? AND day = ?').all(tripId, day) as Array<{ rider_id: string }>).map((r) => r.rider_id);
    const segQ = this.db.prepare('SELECT type, start, "end", name, difficulty, vertical_m, top_speed_mps, trails FROM segments WHERE trip_id = ? AND day = ? AND rider_id = ? ORDER BY idx');
    const jumpQ = this.db.prepare(`SELECT t, airtime_ms FROM events WHERE trip_id = ? AND day = ? AND rider_id = ? AND type = 'jump' AND airtime_ms IS NOT NULL ORDER BY t`);
    const joltQ = this.db.prepare('SELECT t, MAX(peak) AS peak FROM motion_jolts WHERE rider_id = ? AND t BETWEEN ? AND ? GROUP BY t ORDER BY t');
    const ptQ = this.db.prepare('SELECT t, lat, lon, spd FROM points WHERE trip_id = ? AND day = ? AND rider_id = ? AND merged = 1 ORDER BY t, src');
    const diffQ = this.db.prepare(`SELECT DISTINCT difficulty FROM segments WHERE rider_id = ? AND type = 'run' AND difficulty IS NOT NULL AND day < ?`);
    const priorQ = this.db.prepare(`SELECT COUNT(*) AS runs, COUNT(DISTINCT trip_id || day) AS days FROM segments WHERE rider_id = ? AND type = 'run' AND day < ?`);
    const riders = new Set(this.store.ridersOf(this.store.getTrip(tripId)!.group_id).map((r) => r.id));
    return ids.filter((id) => riders.has(id)).map((id) => {
      const track: MTrack = { t: [], lat: [], lon: [], spd: [] };
      for (const p of ptQ.all(tripId, day, id) as Array<{ t: number; lat: number; lon: number; spd: number | null }>) {
        if (track.t.length && track.t[track.t.length - 1] === p.t) continue;
        track.t.push(p.t); track.lat.push(p.lat); track.lon.push(p.lon); track.spd.push(p.spd);
      }
      const prior = priorQ.get(id, day) as { runs: number; days: number };
      const n = track.t.length;
      const jolts = n ? joltQ.all(id, track.t[0], track.t[n - 1]) as Array<{ t: number; peak: number }> : [];
      return {
        id,
        segments: segQ.all(tripId, day, id) as MSeg[],
        jumps: jumpQ.all(tripId, day, id) as Array<{ t: number; airtime_ms: number }>,
        jolts,
        track,
        priorDifficulties: (diffQ.all(id, day) as Array<{ difficulty: string }>).map((r) => r.difficulty),
        priorRuns: prior.runs,
        priorDays: prior.days,
      };
    });
  }
}

const FIRST_NAMES: Record<string, string> = {
  intermediate: 'First blue run ever', advanced: 'First black run ever', expert: 'First double black ever', freeride: 'First off-piste run ever',
};

/**
 * A moment as a phone alert (0.9.11), worded like its card on the map
 * (web ui/MomentCard.tsx momentText): "DUNK · First blue run" over
 * "South Look Ma". Null for a moment that gets no card.
 */
export function momentAlert(m: Moment, nameOf: (id: string) => string, imperial: boolean): { title: string; body: string } | null {
  const n = m.rider_ids.map(nameOf).filter(Boolean);
  if (!n.length) return null;
  const who = n.length === 1 ? n[0] : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
  const v = m.value ?? 0;
  const on = m.place ? ` on the ${m.place} run` : '';
  const speed = (mps: number) => (imperial ? `${Math.round(mps * 2.23694)} mph` : `${Math.round(mps * 3.6)} km/h`);
  const height = (h: number) => (imperial ? `${Math.round(h * 3.28084).toLocaleString('en-US')} ft` : `${Math.round(h).toLocaleString('en-US')} m`);
  let what: string, line: string | null;
  switch (m.kind) {
    case 'air': what = 'Big air'; line = `${(v / 1000).toFixed(1)} seconds in the air${on}`; break;
    case 'top_speed': what = 'Fastest today'; line = `${speed(v)}${on}`; break;
    case 'first':
      if (!FIRST_NAMES[m.what ?? '']) return null;
      what = FIRST_NAMES[m.what ?? '']; line = m.place; break;
    case 'made_it_down': what = 'Top to bottom'; line = m.place ? `${m.place}, ${height(v)}` : height(v); break;
    case 'met_up': what = 'Met up'; line = m.place ? `Near ${m.place}` : null; break;
    case 'milestone':
      if (m.what === 'vertical') { what = `${height(v)} downhill today`; line = null; break; }
      if (m.what === 'runs') { what = `${v} runs today`; line = null; break; }
      if (m.what === 'days') { what = `${v} days on the snow`; line = null; break; }
      return null;
    default: return null;
  }
  return line ? { title: `${who} · ${what}`, body: line } : { title: who, body: what };
}
