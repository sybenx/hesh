// Phone vs watch (contract 0.8.4): the day read's `compare` block, kept for
// the shown day, and the runs and lifts of both sides matched up by overlap.
// `compare` has one entry per rider with both phone and watch fixes that day,
// each side processed on its own. The merged day (where the watch wins) stays
// the default everywhere; this is only for comparing.
import type { Day, Segment } from '../api';
import type { components } from '../generated/api';
import { state } from '../store';

export type RiderCompare = components['schemas']['DayCompare'];

let shownKey = '';
const byRider = new Map<string, RiderCompare>();
/** The shown day's side by side list (0.9.9): riders who said yes, most drop first. Null from older servers. */
let ranked: string[] | null = null;

const keyOf = (tripId: string, date: string) => `${tripId}/${date}`;

/** Called with every day read the map applies (live.ts applyDay). */
export function applyCompare(d: Day, full: boolean) {
  const key = keyOf(d.trip.id, d.date);
  if (full || key !== shownKey) { byRider.clear(); shownKey = key; }
  // With `since` the block covers the same riders as `stats`: a rider there
  // without an entry no longer has both sides.
  else for (const st of d.stats) byRider.delete(st.rider_id);
  for (const c of d.compare ?? []) byRider.set(c.rider_id, c);
  // Always the whole list, also on a top-up.
  if (d.ranking) ranked = d.ranking;
  else if (full) ranked = null;
}

/**
 * Who is compared on the shown day, most drop first: only riders who said
 * yes. Someone who just changed their answer drops out (or comes in) at once,
 * before the day is read again.
 */
export function rankingFor(): string[] {
  if (!state.trip || !state.date || shownKey !== keyOf(state.trip.id, state.date)) return [];
  const yes = (id: string) => state.riders.get(id)?.compare === true;
  const ranked0 = ranked ?? [...state.stats.values()].filter((st) => st.run_count > 0).sort((a, b) => b.vertical_m - a.vertical_m).map((st) => st.rider_id);
  const out = ranked0.filter(yes);
  // Said yes since the day was read: in, by their drop.
  for (const st of state.stats.values()) {
    if (st.run_count > 0 && yes(st.rider_id) && !out.includes(st.rider_id)) out.push(st.rider_id);
  }
  const drop = (id: string) => state.stats.get(id)?.vertical_m ?? 0;
  return out.sort((a, b) => drop(b) - drop(a));
}

/** Phone and watch side by side for a rider on the shown day; null unless both recorded it. */
export function compareFor(riderId: string | null | undefined): RiderCompare | null {
  if (!riderId || !state.trip || !state.date) return null;
  if (shownKey !== keyOf(state.trip.id, state.date)) return null;
  return byRider.get(riderId) ?? null;
}

// ---------------------------------------------------------------- splits

export interface Split {
  type: 'run' | 'lift';
  name: string | null;
  difficulty: string | null;
  phone: Segment | null;
  watch: Segment | null;
  start: number;
}

const overlap = (a: Segment, b: Segment) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

/**
 * The day's runs and lifts, each phone one paired with the watch one it
 * overlaps most (same kind, at least a third of the shorter one), one to one.
 * What only one side found stays on its own row.
 */
export function splits(c: RiderCompare): Split[] {
  const P = c.phone.segments.filter((s) => s.type !== 'idle');
  const W = c.watch.segments.filter((s) => s.type !== 'idle');
  const pairs: { i: number; j: number; o: number }[] = [];
  for (let i = 0; i < P.length; i++) {
    for (let j = 0; j < W.length; j++) {
      if (P[i].type !== W[j].type) continue;
      const o = overlap(P[i], W[j]);
      const shorter = Math.min(P[i].end - P[i].start, W[j].end - W[j].start);
      if (o > 0 && o >= shorter / 3) pairs.push({ i, j, o });
    }
  }
  pairs.sort((a, b) => b.o - a.o);
  const pi = new Map<number, number>(), wj = new Set<number>();
  for (const p of pairs) {
    if (pi.has(p.i) || wj.has(p.j)) continue;
    pi.set(p.i, p.j); wj.add(p.j);
  }
  const out: Split[] = [];
  P.forEach((p, i) => {
    const w = pi.has(i) ? W[pi.get(i)!] : null;
    out.push({
      type: p.type as 'run' | 'lift',
      name: w?.name ?? p.name ?? null,
      difficulty: w?.difficulty ?? p.difficulty ?? null,
      phone: p, watch: w, start: Math.min(p.start, w?.start ?? p.start),
    });
  });
  W.forEach((w, j) => {
    if (wj.has(j)) return;
    out.push({ type: w.type as 'run' | 'lift', name: w.name ?? null, difficulty: w.difficulty ?? null, phone: null, watch: w, start: w.start });
  });
  return out.sort((a, b) => a.start - b.start);
}
