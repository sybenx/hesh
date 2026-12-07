// Everyone's day side by side: one thin row per rider along the day, their
// runs as blocks in their own color. A faint line while they were up on the
// mountain, a gap when they stopped for a while (lunch), and a soft band
// behind the rows where two of them were on the same run together. Tapping a
// block plays that run. Shown under the timeline while looking back, and on
// the day summary (only your row there).
import type { Segment } from '../api';
import { trackAt } from '../replay';
import { state } from '../store';
import { Avatar } from './common';
import { fmt } from './format';
import { playRun } from './Timeline';

/** A small mark on a rider's row at a time (moments, once the server sends them). */
export interface StripMark {
  key: string;
  riderId: string;
  t: number;
  /** what a screen reader says for it */
  label: string;
}

/** Stops shorter than this keep the line going (a lift line, a breather); longer ones show as a gap. */
const BREAK_MS = 12 * 60_000;
/** Riding together: on runs at the same time, this close at the middle of it. */
const TOGETHER_M = 250;
const TOGETHER_MIN_MS = 20_000;
/** A tap this close to a block (in px) plays it: blocks can be thin. */
const TAP_SLOP_PX = 14;

interface Row {
  id: string;
  runs: Segment[];
  /** when they were up on the mountain, stops shorter than BREAK_MS bridged */
  out: [number, number][];
}

/** The riders who did anything but stand around on the shown day: me first, then the group's order. */
export function stripRiders(only?: string | null): string[] {
  const me = state.me?.rider.id ?? null;
  const ids: string[] = [];
  for (const id of state.riders.keys()) {
    if (only && id !== only) continue;
    const segs = state.segments.get(id);
    if (segs?.some((g) => g.type === 'run')) ids.push(id);
  }
  return ids.sort((a, b) => (a === me ? -1 : b === me ? 1 : 0));
}

/** The span the shown riders were out, to the half hour: for a strip that
 *  doesn't have to line up with the timeline (the day summary). */
export function stripRange(only?: string | null): [number, number] | null {
  let lo = Infinity, hi = -Infinity;
  for (const id of stripRiders(only)) {
    for (const g of state.segments.get(id) ?? []) {
      if (g.type === 'idle') continue;
      lo = Math.min(lo, g.start);
      hi = Math.max(hi, g.end);
    }
  }
  if (!(hi > lo)) return null;
  const half = 30 * 60_000;
  lo = Math.floor(lo / half) * half;
  hi = Math.max(Math.ceil(hi / half) * half, lo + 2 * half);
  return [lo, hi];
}

function rowOf(id: string): Row {
  const segs = (state.segments.get(id) ?? []).filter((g) => g.type !== 'idle').sort((a, b) => a.start - b.start);
  const out: [number, number][] = [];
  for (const g of segs) {
    const last = out[out.length - 1];
    if (last && g.start - last[1] < BREAK_MS) last[1] = Math.max(last[1], g.end);
    else out.push([g.start, g.end]);
  }
  return { id, runs: segs.filter((g) => g.type === 'run'), out };
}

function metersApart(a: { lon: number; lat: number }, b: { lon: number; lat: number }): number {
  const dy = (b.lat - a.lat) * 111_320;
  const dx = (b.lon - a.lon) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/** Times when two or more riders were on a run together, merged. */
function togetherSpans(rows: Row[]): [number, number][] {
  const spans: [number, number][] = [];
  for (let i = 0; i < rows.length; i++) {
    const ta = state.tracks.get(rows[i].id);
    if (!ta) continue;
    for (let j = i + 1; j < rows.length; j++) {
      const tb = state.tracks.get(rows[j].id);
      if (!tb) continue;
      for (const a of rows[i].runs) for (const b of rows[j].runs) {
        const s = Math.max(a.start, b.start), e = Math.min(a.end, b.end);
        if (e - s < TOGETHER_MIN_MS) continue;
        const mid = (s + e) / 2;
        const pa = trackAt(ta, mid), pb = trackAt(tb, mid);
        if (pa && pb && metersApart(pa, pb) <= TOGETHER_M) spans.push([s, e]);
      }
    }
  }
  spans.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1] + 60_000) last[1] = Math.max(last[1], sp[1]);
    else merged.push([...sp]);
  }
  return merged;
}

/** Whole hours between lo and hi in the resort's zone, every two when the day is long. */
function hourTicks(lo: number, hi: number): { t: number; label: string }[] {
  const tz = state.trip?.resort.timezone;
  let parts: Intl.DateTimeFormatPart[];
  let hourFmt: Intl.DateTimeFormat;
  try {
    parts = new Intl.DateTimeFormat('en-US', { minute: 'numeric', second: 'numeric', timeZone: tz }).formatToParts(lo);
    hourFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', timeZone: tz });
  } catch {
    parts = new Intl.DateTimeFormat('en-US', { minute: 'numeric', second: 'numeric' }).formatToParts(lo);
    hourFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });
  }
  const min = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  const sec = Number(parts.find((p) => p.type === 'second')?.value ?? 0);
  let t = lo - (min * 60 + sec) * 1000 - (lo % 1000);
  if (t < lo) t += 3600_000;
  const step = hi - lo > 6.5 * 3600_000 ? 2 : 1;
  const out: { t: number; label: string }[] = [];
  for (let k = 0; t <= hi; t += 3600_000, k++) {
    if (k % step) continue;
    out.push({ t, label: hourFmt.format(t) });
  }
  return out;
}

const runLabel = (name: string, g: Segment) => `${name}, ${g.name ?? 'a run'} at ${fmt.clock(g.start)}`;

/**
 * The rows. `lo`/`hi` are the day's span (the timeline's), `T` the time shown
 * (null when live). `only` keeps one rider's row. `marks` sit above the
 * blocks; nothing passes any yet.
 */
export function Everyone({ lo, hi, T, only, marks = [], onPlay }: {
  lo: number; hi: number; T: number | null; only?: string | null; marks?: StripMark[]; onPlay?: () => void;
}) {
  const ids = stripRiders(only);
  if (!ids.length || !(hi > lo)) return null;
  const rows = ids.map(rowOf);
  const bands = rows.length > 1 ? togetherSpans(rows) : [];
  const me = state.me?.rider.id ?? null;
  const x = (t: number) => Math.min(1, Math.max(0, (t - lo) / (hi - lo)));
  const pct = (t: number) => `${(x(t) * 100).toFixed(3)}%`;
  const wid = (a: number, b: number) => `${(Math.max(0, x(b) - x(a)) * 100).toFixed(3)}%`;
  const showT = T !== null && T >= lo && T <= hi;

  const play = (id: string, g: Segment) => { onPlay?.(); playRun(id, g); };

  /** A tap anywhere on a row plays the block under it, or the nearest one close by. */
  const tapRow = (row: Row, e: MouseEvent) => {
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    const t = lo + ((e.clientX - r.left) / r.width) * (hi - lo);
    const slop = (TAP_SLOP_PX / r.width) * (hi - lo);
    let best: Segment | null = null, bestD = Infinity;
    for (const g of row.runs) {
      const d = t < g.start ? g.start - t : t > g.end ? t - g.end : 0;
      if (d < bestD) { bestD = d; best = g; }
    }
    if (best && bestD <= slop) play(row.id, best);
  };

  return (
    <div class="ev" role="group" aria-label={only ? 'Your runs' : "Everyone's runs"}>
      <div class="ev-rows">
        <div class="ev-bands" aria-hidden="true">
          {bands.map(([a, b]) => <span key={a} class="ev-band" style={{ left: pct(a), width: wid(a, b) }} />)}
          {showT && <span class="ev-now" style={{ left: pct(T!) }} />}
        </div>
        {rows.map((row) => {
          const r = state.riders.get(row.id)!;
          const name = row.id === me ? 'You' : r.name;
          return (
            <div class="ev-row" key={row.id}>
              <div class="ev-who"><Avatar r={r} size={20} /><span>{name}</span></div>
              <div class="ev-track" style={{ '--c': r.color } as never} onClick={(e) => tapRow(row, e)}>
                {row.out.map(([a, b]) => <span key={a} class="ev-out" style={{ left: pct(a), width: wid(a, b) }} />)}
                {row.runs.map((g) => {
                  const on = showT && g.start <= T! && T! <= g.end;
                  return (
                    <button key={g.start} type="button" class={`ev-run${on ? ' is-on' : ''}`} style={{ left: pct(g.start), width: wid(g.start, g.end) }}
                      aria-label={runLabel(name, g)}
                      onClick={(e) => { e.stopPropagation(); play(row.id, g); }} />
                  );
                })}
                {/* Moments go here (step 8): small marks above the blocks. */}
                {marks.filter((m) => m.riderId === row.id && m.t >= lo && m.t <= hi).map((m) => (
                  <span key={m.key} class="ev-mark" style={{ left: pct(m.t) }} role="img" aria-label={m.label} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <div class="ev-ticks" aria-hidden="true">
        {hourTicks(lo, hi).map((k) => <span key={k.t} style={{ left: pct(k.t) }}>{k.label}</span>)}
      </div>
    </div>
  );
}
