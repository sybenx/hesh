// Everyone's whole day side by side: one row per rider, each showing their
// day the way the timeline does everywhere (dayline.ts): runs as blocks in
// their color, lifts as a gray bar, walks and hops dotted gray, short stops
// a thin line, breaks a gap. Photos, messages, bookmarks and moments sit
// above the row. The rows are an overview, not something to drag: a run at
// this scale is a few pixels. A tap on a row (or a face) opens that rider's
// day at the spot tapped; a mark opens what it marks. Under the timeline
// while looking back, and on the day summary (only your row there).
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { liftRideCount, liftsOf, piecesOf, runsOf, type Piece } from '../dayline';
import { state } from '../store';
import { dtf } from '../time';
import { Avatar } from './common';
import { IconChat, IconWreck } from './icons';
import { openRun } from './Timeline';

/** A mark above a rider's row at a time: a photo, a message, a bookmark, a wreck or a moment. */
export interface StripMark {
  key: string;
  riderId: string;
  t: number;
  /** what a screen reader says for it */
  label: string;
  /** moments when unset */
  kind?: 'moment' | 'bookmark' | 'photo' | 'chat' | 'wreck';
  /** a photo's small picture */
  img?: string | null;
  /** jump there and open it */
  open?: () => void;
}

/** A tap this close to a run (px) lands on it: blocks can be thin at this scale. */
const TAP_SLOP_PX = 10;
/** A finger sliding sideways this far (px) along the rows moves the time instead of tapping. */
const SLIDE_PX = 6;
/** Marks of one kind closer than this (px) on a row show as one. */
const MARK_GAP_PX = 9;
/** "Break" is written in a break this wide (px) or wider. */
const BREAK_LABEL_PX = 40;

/** The riders who were out on the shown day (runs or not): me first, then the group's order. */
export function stripRiders(only?: string | null): string[] {
  const me = state.me?.rider.id ?? null;
  const ids: string[] = [];
  for (const id of state.riders.keys()) {
    if (only && id !== only) continue;
    if (piecesOf(id).length || (state.tracks.get(id)?.t.length ?? 0) > 1) ids.push(id);
  }
  return ids.sort((a, b) => (a === me ? -1 : b === me ? 1 : 0));
}

/** The span the shown riders were out, to the half hour: for a strip that
 *  doesn't have to line up with the timeline (the day summary). */
export function stripRange(only?: string | null): [number, number] | null {
  let lo = Infinity, hi = -Infinity;
  for (const id of stripRiders(only)) {
    const list = piecesOf(id);
    if (!list.length) continue;
    lo = Math.min(lo, list[0].start);
    hi = Math.max(hi, list[list.length - 1].end);
  }
  if (!(hi > lo)) return null;
  const half = 30 * 60_000;
  lo = Math.floor(lo / half) * half;
  hi = Math.max(Math.ceil(hi / half) * half, lo + 2 * half);
  return [lo, hi];
}

/** Whole hours between lo and hi in the resort's zone, every two when the day is long. */
function hourTicks(lo: number, hi: number): { t: number; label: string }[] {
  const tz = state.trip?.resort.timezone;
  let parts: Intl.DateTimeFormatPart[];
  let hourFmt: Intl.DateTimeFormat;
  try {
    parts = dtf('en-US', { minute: 'numeric', second: 'numeric', timeZone: tz }).formatToParts(lo);
    hourFmt = dtf(undefined, { hour: 'numeric', timeZone: tz });
  } catch {
    parts = dtf('en-US', { minute: 'numeric', second: 'numeric' }).formatToParts(lo);
    hourFmt = dtf(undefined, { hour: 'numeric' });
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

/** "11 runs", "1 run", "No runs". */
export function runCount(n: number): string {
  return n === 0 ? 'No runs' : n === 1 ? '1 run' : `${n} runs`;
}

/** A rider's row label: their runs, or on a day with none, their lift rides ("5 gondola rides"). */
function rowCount(id: string): string {
  const n = runsOf(id).length;
  if (n > 0) return runCount(n);
  const rides = liftsOf(id);
  return rides.length ? liftRideCount(rides) : runCount(0);
}

/**
 * A day's stretches drawn along a line (the rows and one rider's day slider
 * use this). `left` and `width` place a stretch; `px` is
 * its width on screen, for whether "Break" fits inside.
 */
export function Pieces({ list, left, width, px, breakPx = BREAK_LABEL_PX }: {
  list: Piece[];
  left: (t: number) => string;
  width: (a: number, b: number) => string;
  px: (a: number, b: number) => number;
  breakPx?: number;
}) {
  return (
    <>
      {list.map((p) => {
        const style = { left: left(p.start), width: width(p.start, p.end) };
        if (p.kind === 'run') return <span key={p.start} class="dp dp-run" style={style} />;
        if (p.kind === 'break') return px(p.start, p.end) >= breakPx ? <span key={p.start} class="dp dp-break" style={style}>Break</span> : null;
        return <span key={p.start} class={`dp dp-${p.kind === 'hop' ? 'walk' : p.kind}`} style={style} />;
      })}
    </>
  );
}

/** A mark's look: a photo's picture, a speech bubble, a flag or a star. */
export function MarkFace({ m }: { m: StripMark }) {
  if (m.kind === 'photo' && m.img) return <img src={m.img} alt="" loading="lazy" draggable={false} />;
  if (m.kind === 'chat') return <IconChat size={11} />;
  if (m.kind === 'wreck') return <IconWreck size={11} />;
  if (m.kind === 'bookmark') return <svg width="10" height="11" viewBox="0 0 24 26" aria-hidden="true"><path d="M5 2h14v21l-7-5-7 5z" fill="currentColor" /></svg>;
  // A moment (a big air, a fastest run): a small star.
  return <svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z" fill="currentColor" /></svg>;
}

/** Marks of one kind closer together than `gap` (ms) show as the first of them. */
export function thinMarks(marks: StripMark[], gap: number): StripMark[] {
  const last = new Map<string, number>();
  const out: StripMark[] = [];
  for (const m of [...marks].sort((a, b) => a.t - b.t)) {
    const k = m.riderId + (m.kind ?? 'moment');
    const at = last.get(k);
    if (at !== undefined && m.t - at < gap) continue;
    last.set(k, m.t);
    out.push(m);
  }
  return out;
}

/** Keeps the width (px) of an element. */
export function useWidth(ref: { current: HTMLElement | null }): number {
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, [ref.current]);
  return w;
}

/**
 * The rows. `lo`/`hi` are the day's span (the timeline's), `T` the time shown
 * (null when live). `only` keeps one rider's row. `win` is the stretch the
 * lower slider covers, outlined. `onPick(id, t)` is a tap on a row
 * (t null for the face); without it, a tap on a run opens that run.
 * `onScrub` moves the time while a finger slides sideways along the rows
 * (up and down still scrolls them when there are many).
 */
export function Everyone({ lo, hi, T, only, marks = [], win = null, onPick, onScrub, big = false }: {
  lo: number; hi: number; T: number | null; only?: string | null; marks?: StripMark[];
  win?: [number, number] | null;
  onPick?: (id: string, t: number | null, run: Piece | null) => void;
  onScrub?: (t: number) => void; big?: boolean;
}) {
  const slid = useRef<{ x: number; on: boolean; moved: boolean } | null>(null);
  const ids = stripRiders(only);
  const trackRef = useRef<HTMLDivElement>(null);
  const tw = useWidth(trackRef);
  const me = state.me?.rider.id ?? null;
  const span = hi - lo;
  const x = (t: number) => Math.min(1, Math.max(0, (t - lo) / span));
  const pct = (t: number) => `${(x(t) * 100).toFixed(3)}%`;
  const wid = (a: number, b: number) => `${(Math.max(0, x(b) - x(a)) * 100).toFixed(3)}%`;
  const px = (a: number, b: number) => Math.max(0, x(b) - x(a)) * tw;
  const marksKey = marks.map((m) => m.key).join();
  const segsKey = ids.map((id) => state.segments.get(id));

  /** A tap on a row's track: the run under the finger (or close by), else the spot. */
  const tapRow = (id: string, e: MouseEvent) => {
    // The end of a slide along the rows is not a tap.
    if (slid.current?.moved) { slid.current = null; return; }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const t = lo + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * span;
    const slop = (TAP_SLOP_PX / r.width) * span;
    let best: Piece | null = null, bestD = Infinity;
    for (const g of runsOf(id)) {
      const d = t < g.start ? g.start - t : t > g.end ? t - g.end : 0;
      if (d < bestD) { bestD = d; best = g; }
    }
    const run = best && bestD <= slop ? best : null;
    if (onPick) onPick(id, t, run);
    else if (run) openRun(id, run);
  };

  const rows = useMemo(() => {
    const gap = (MARK_GAP_PX / Math.max(1, tw)) * span;
    const shown = thinMarks(marks.filter((m) => m.t >= lo && m.t <= hi), gap);
    return ids.map((id) => {
      const r = state.riders.get(id)!;
      const name = id === me ? 'You' : r.name;
      const n = rowCount(id);
      const who = (
        <>
          <Avatar r={r} size={18} />
          <span class="ev-name"><b>{name}</b><small>{n}</small></span>
        </>
      );
      return (
        <div class="ev-row" key={id} style={{ '--c': r.color } as never}>
          {onPick
            ? <button type="button" class="ev-who" aria-label={`${name}, ${n}`} onClick={() => onPick(id, null, null)}>{who}</button>
            : <div class="ev-who">{who}</div>}
          <div class="ev-track" ref={id === ids[0] ? trackRef : undefined} onClick={(e) => tapRow(id, e)}
            role={onPick ? 'button' : undefined} aria-label={onPick ? `${name}'s day` : undefined}>
            <Pieces list={piecesOf(id)} left={pct} width={wid} px={px} />
            {shown.filter((m) => m.riderId === id).map((m) => (
              <button key={m.key} type="button" class={`ev-mark is-${m.kind ?? 'moment'}`} style={{ left: pct(m.t) }} aria-label={m.label}
                onClick={(e) => { e.stopPropagation(); if (slid.current?.moved) { slid.current = null; return; } m.open?.(); }}>
                <MarkFace m={m} />
              </button>
            ))}
          </div>
        </div>
      );
    });
  }, [...segsKey, lo, hi, tw, marksKey, me, !!onPick, ids.join()]);

  const timeAt = (x: number) => {
    const r = trackRef.current!.getBoundingClientRect();
    return lo + Math.min(1, Math.max(0, (x - r.left) / r.width)) * span;
  };
  const slide = onScrub && {
    onPointerDown: (e: PointerEvent) => { slid.current = { x: e.clientX, on: true, moved: false }; },
    onPointerMove: (e: PointerEvent) => {
      const g = slid.current;
      if (!g?.on || (!g.moved && Math.abs(e.clientX - g.x) < SLIDE_PX)) return;
      if (!g.moved) {
        g.moved = true;
        try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* lost pointer */ }
      }
      onScrub(timeAt(e.clientX));
    },
    onPointerUp: () => { if (slid.current) slid.current.on = false; },
    onPointerCancel: () => { slid.current = null; },
  };

  if (!ids.length || !(hi > lo)) return null;
  const showT = T !== null && T >= lo && T <= hi;
  let overlay: JSX.Element | null = null;
  if (showT || win) {
    overlay = (
      <div class="ev-overlay" aria-hidden="true">
        {win && <span class="ev-win" style={{ left: pct(win[0]), width: wid(win[0], win[1]) }} />}
        {showT && <span class="ev-now" style={{ left: pct(T!) }} />}
      </div>
    );
  }
  return (
    <div class={`ev${marks.length ? '' : ' is-bare'}${big ? ' is-big' : ''}`} role="group" aria-label={only ? 'Your day' : "Everyone's day"}>
      <div class={`ev-scroll${onScrub ? ' can-slide' : ''}`} {...slide}>
        <div class="ev-rows">
          {overlay}
          {rows}
        </div>
      </div>
      <div class="ev-ticks" aria-hidden="true">
        {hourTicks(lo, hi).map((k) => <span key={k.t} style={{ left: pct(k.t) }}>{k.label}</span>)}
      </div>
    </div>
  );
}
