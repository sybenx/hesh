// The day's timeline, at the bottom of the map: someone's whole day (runs,
// lifts, walks and breaks, dayline.ts), not only the runs.
//
// At rest (the Dec 6 layout, and it stays): Play, the time and LIVE on one
// line, the whole day as one slider with a dot for each photo and message,
// its start and end under it, and the rider strip under the card's timeline
// (BottomCard.tsx). Sliding the day slider back, or a tap on it (which keeps
// the time), opens the history over it. The card grows upward, so the slider
// stays under the finger; once the finger lifts, the rows carry the day and
// the day slider steps aside:
// - the fine slider: one piece of the day at a time (a run, a lift ride, a
//   walk, a stop or a break, or the moments between two of them), so a
//   finger's width is seconds. Pushing on past either end moves to the next
//   or previous piece; the arrows step one piece at a time.
// - everyone's day as rows (lined up with the day slider under them), with
//   the day's photos, messages, bookmarks and moments; sliding along them
//   moves the time, a tap opens that rider's day there. About five rows
//   show; more scroll.
// One person (the rider tapped, state.selected): their row, bigger, and a
// line saying what they're doing at the time shown ("Run 7 · Whiskey Jack,
// lap 2", "Waiting for Avanti · 5 min").
// Using the map (or Back) folds the history away; the time stays.
// Live, only the day slider's knob can be grabbed.
//
// Play goes through the whole day: runs at RUN_RATE, lifts and walks faster,
// breaks squeezed to a moment (the speeds are in dayline.ts).
import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Moment, Segment } from '../api';
import { bookmarksOf } from '../bookmarks';
import { everyonePieces, pieceAt, piecesOf, playAdvance, playFrom, resetPlay, runTitle, RUN_RATE, stretchAt, stretchesOf, UNSORTED_MS, type Piece, type PieceKind, type Stretch } from '../dayline';
import { finishHighlights, highlightStep, highlightsReady, playHighlights } from '../highlights';
import { atHome, goLive } from '../live';
import { follow, noteScrub, noteTimeline, reframeStretch } from '../map/follow';
import { viewerMoveCount } from '../map/map';
import { cachePackage, pkgKey } from '../offline';
import { dayRange, riderNow, ridingNowCount } from '../replay';
import { isLive, serverNow, state, update, viewT } from '../store';
import { useStore } from './common';
import { showEveryone } from './Controls';
import { Everyone, stripRiders, type StripMark } from './Everyone';
import { fmt, statusLine } from './format';
import { IconChevron, IconClose, IconDownload, IconPause, IconPlay } from './icons';
import { momentText } from './MomentCard';
import { closeRider, openRiderCard } from './RiderSheet';
import { DiffMark } from './TrailCard';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

/** Pushing on past an end of the lower slider this far (px) moves to the next or previous stretch. */
const PUSH_PX = 36;
/** Let go of a slider this close to now (ms) on today: back to live. */
const LIVE_SNAP_MS = 5_000;
/** A finger moving up or down this far (px) on the bottom card, quickly, folds or opens the history. */
const SWIPE_PX = 40;
/** Live, a finger this close (px) to the day slider's knob grabs it; elsewhere on the bar does nothing. */
const KNOB_GRAB_PX = 26;
/** A finger sliding this far (px) on the day slider moves the time; less is a tap. */
const SLIDE_PX = 5;

/** Today or a trip day someone can go live from. */
function canGoLive() {
  return (!!state.today && state.days.includes(state.today)) || state.trips.some((t) => t.status === 'current');
}

/** "Wreck: DUNK at 10:34 AM on Ski School Ledges" (you are "You"). */
export function wreckLabel(m: Moment): string {
  const id = m.rider_ids[0];
  const who = id === state.me?.rider.id ? 'You' : state.riders.get(id)?.name ?? 'Someone';
  return `Wreck: ${who} at ${fmt.clock(m.t)}${m.place ? ` on ${m.place}` : ''}`;
}

/** Plays a wreck from a few seconds before it, the camera on whoever went down. */
export function openWreck(m: Moment) {
  setViewTime(m.start);
  follow([m.rider_ids[0]]);
  resetPlay();
  update({ playing: true });
}

/** Back to live: the day the map opens on, at now, the history folded. */
function backToLive() {
  // One rider's day open: back to everyone too, so the card folds rather than opening their card.
  update({ playing: false, history: false, selected: null, following: false, followIds: [], followAuto: false });
  goLive();
}

/** Move the map's time; at the right-hand end of today, back to live.
 *  `keepFollow`: the camera stays on the one rider it was asked to follow,
 *  or moves to the rider whose day is open and stays on them. */
export function setViewTime(t: number, keepFollow = false) {
  noteTimeline();
  const [lo, hi] = dayRange();
  const today = state.date === state.today;
  if (today && t >= hi - (hi - lo) * 0.004) { update({ viewTime: null, playing: false, following: false }); return; }
  const sel = keepFollow ? state.selected : null;
  const one = !state.followAuto && state.followIds.length === 1;
  const onSel = !!sel && one && state.following && state.followIds[0] === sel;
  update({ viewTime: Math.round(clamp(t, lo, hi)), following: sel ? onSel : keepFollow && one });
  if (sel && !onSel) follow([sel]);
}

/** Dragging everyone's sliders: the time moves, and the camera goes with whoever is on a run. */
function scrubTo(t: number) {
  const [lo, hi] = dayRange();
  noteScrub();
  update({ viewTime: Math.round(clamp(t, lo, hi)) });
}

/** Let go of a slider at the very end of today: back to live. */
function letGo() {
  const end = dayRange()[1];
  if (state.date === state.today && state.viewTime !== null && state.viewTime >= end - LIVE_SNAP_MS) setViewTime(end);
}

/** Open a rider's day at one stretch (a run, a lift, a walk): paused at its
 *  start, the map framing the whole stretch and holding still while the time
 *  moves through it (map/follow.ts). */
export function showStretch(id: string, p: { start: number }) {
  noteTimeline();
  update({ selected: id, viewTime: p.start, playing: false, panel: null, trail: null, following: false, followIds: [], followAuto: false, highlights: null, history: true });
  // Once the card has settled at its new height.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (state.selected !== id) return;
    reframeStretch();
    follow([id]);
  }));
}

/** A run tapped on a row or in a list: that rider's day, at that run. */
export function openRun(id: string, run: Piece) {
  showStretch(id, run);
}

/** Play or pause. Play goes through the whole day of the rider whose day is open, else everyone's. */
export function togglePlay() {
  if (state.playing) { update({ playing: false }); return; }
  noteTimeline();
  const today = state.date === state.today;
  resetPlay();
  const [lo, hi] = dayRange();
  update({ playing: true, viewTime: playFrom(state.viewTime, state.selected, today, lo, hi) });
}

/** The replay clock. Mounted once by App, so opening a rider's card doesn't stop it. */
export function usePlayer() {
  const s = useStore();
  useEffect(() => {
    if (!s.playing) return;
    let raf = 0;
    let prev = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(now - prev, 400);
      prev = now;
      const [, hi] = dayRange();
      const T = state.viewTime ?? hi;
      if (state.highlights && !state.highlights.done) {
        // The day's highlights: only the picked runs, one after the other.
        const step = highlightStep(T, dt * (state.highlights.rate ?? RUN_RATE));
        if (step === null) { finishHighlights(); return; }
        update({ viewTime: Math.round(step) });
        raf = requestAnimationFrame(tick);
        return;
      }
      const today = state.date === state.today;
      const next = playAdvance(T, dt, state.selected, today);
      if (next === null || next >= hi) {
        // The end of the day: today goes back to live, another day rests there.
        if (today) update({ viewTime: null, playing: false });
        else update({ viewTime: Math.min(T, hi), playing: false });
        return;
      }
      update({ viewTime: Math.round(next) });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [s.playing]);
}

// ---------------------------------------------------------------- marks

/** Everyone's photos, messages, bookmarks and moments between lo and hi, each opening what it marks. */
function dayMarks(lo: number, hi: number): StripMark[] {
  const out: StripMark[] = [];
  const name = (id: string) => (id === state.me?.rider.id ? 'You' : state.riders.get(id)?.name ?? 'Someone');
  for (const m of state.moments) {
    if (m.kind === 'wreck') continue;
    const text = m.feed ? momentText(m) : null;
    if (!text || m.t < lo || m.t > hi) continue;
    for (const id of m.rider_ids) {
      out.push({ key: `m${m.id}:${id}`, riderId: id, t: m.t, kind: 'moment', label: text.line ? `${text.what}, ${text.line}` : text.what,
        open: () => { setViewTime(m.start, true); resetPlay(); update({ playing: true }); } });
    }
  }
  for (const e of bookmarksOf()) {
    if (e.t < lo || e.t > hi) continue;
    out.push({ key: 'b' + e.id, riderId: e.rider_id, t: e.t, kind: 'bookmark', label: `Bookmark at ${fmt.clock(e.t)}`, open: () => setViewTime(e.t, true) });
  }
  for (const m of state.media.values()) {
    if (!m.preview_url || m.taken_at < lo || m.taken_at > hi) continue;
    out.push({ key: 'p' + m.id, riderId: m.rider_id, t: m.taken_at, kind: 'photo', img: m.preview_url,
      label: `${m.kind === 'video' ? 'Video' : 'Photo'} from ${name(m.rider_id)} at ${fmt.clock(m.taken_at)}`,
      open: () => { setViewTime(m.taken_at, true); update({ viewer: m.id }); } });
  }
  for (const m of state.messages.values()) {
    if (m.pending || m.failed || m.t < lo || m.t > hi) continue;
    out.push({ key: 'c' + m.id, riderId: m.rider_id, t: m.t, kind: 'chat', label: `Message from ${name(m.rider_id)} at ${fmt.clock(m.t)}`,
      open: () => { setViewTime(m.t, true); update({ panel: 'chat' }); } });
  }
  // Wrecks last, so a photo or message at the same moment never hides one.
  for (const m of state.moments) {
    if (m.kind !== 'wreck' || m.t < lo || m.t > hi) continue;
    out.push({ key: 'w' + m.id, riderId: m.rider_ids[0], t: m.t, kind: 'wreck', label: wreckLabel(m), open: () => openWreck(m) });
  }
  return out;
}

// ---------------------------------------------------------------- the sliders

/** A dot over the day slider for each photo (square), message (round) and wreck (a burst), in the rider's color. */
function sliderMarks(lo: number, hi: number) {
  const s = state;
  const out: { left: number; kind: 'msg' | 'media' | 'wreck'; color: string; key: string }[] = [];
  const span = Math.max(1, hi - lo);
  for (const m of s.messages.values()) {
    if (m.pending || m.failed || m.t < lo || m.t > hi) continue;
    out.push({ left: (m.t - lo) / span, kind: 'msg', color: s.riders.get(m.rider_id)?.color ?? '#687080', key: 'm' + m.id });
  }
  for (const m of s.media.values()) {
    if (m.taken_at < lo || m.taken_at > hi) continue;
    out.push({ left: (m.taken_at - lo) / span, kind: 'media', color: s.riders.get(m.rider_id)?.color ?? '#687080', key: 'p' + m.id });
  }
  // Wrecks last: drawn over a photo or message dot at the same moment.
  for (const m of s.moments) {
    if (m.kind !== 'wreck' || m.t < lo || m.t > hi) continue;
    out.push({ left: (m.t - lo) / span, kind: 'wreck', color: s.riders.get(m.rider_ids[0])?.color ?? '#687080', key: 'w' + m.id });
  }
  return out;
}

/**
 * The whole day as one slider, with a dot for each photo and message. With
 * the history open it lines up under everyone's rows. Sliding it only moves
 * the time (opening the history would shift the slider under the finger); a
 * tap opens the history and keeps the time (with the history open, a tap
 * moves the time there). Live, only the knob can be grabbed, so a brush of
 * the bar doesn't leave live.
 */
function HistorySlider({ lo, hi, T, live, onSet }: { lo: number; hi: number; T: number; live: boolean; onSet: (t: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const g = useRef({ on: false, x: 0, y: 0, moved: false });
  const [drag, setDrag] = useState(false);
  const f = clamp((T - lo) / Math.max(1, hi - lo), 0, 1);
  const timeAt = (cx: number) => {
    const r = ref.current!.getBoundingClientRect();
    return lo + clamp((cx - r.left) / r.width, 0, 1) * (hi - lo);
  };
  const down = (e: PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    if (live && Math.abs(e.clientX - (r.left + f * r.width)) > KNOB_GRAB_PX) return;
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* lost pointer */ }
    g.current = { on: true, x: e.clientX, y: e.clientY, moved: false };
  };
  const move = (e: PointerEvent) => {
    const d = g.current;
    if (!d.on) return;
    if (!d.moved) {
      const dx = Math.abs(e.clientX - d.x), dy = Math.abs(e.clientY - d.y);
      // A finger going up or down isn't sliding the day: let it go (and don't count it as a tap).
      if (dy >= SLIDE_PX && dy > dx) { d.on = false; return; }
      if (dx < SLIDE_PX) return;
      d.moved = true;
      setDrag(true);
      update({ playing: false, history: true });
    }
    onSet(timeAt(e.clientX));
  };
  const up = (e: PointerEvent) => {
    const d = g.current;
    if (!d.on) return;
    d.on = false;
    setDrag(false);
    if (d.moved) { letGo(); return; }
    if (!state.history) { update({ history: true }); return; }
    if (live) return;
    update({ playing: false });
    onSet(timeAt(e.clientX));
    letGo();
  };
  const cancel = () => { g.current.on = false; setDrag(false); };
  const key = (e: KeyboardEvent) => {
    const step = (e.shiftKey ? 10 : 1) * 60_000;
    if (e.key === 'ArrowLeft') onSet(T - step);
    else if (e.key === 'ArrowRight') onSet(T + step);
    else if (e.key === 'Home') onSet(lo);
    else if (e.key === 'End') onSet(hi);
    else if (e.key === 'Enter' || e.key === ' ') { update({ history: !state.history }); }
    else return;
    e.preventDefault();
  };
  return (
    <div class={`slider day-slider${drag ? ' is-drag' : ''}${live ? ' is-live' : ''}`} ref={ref} role="slider" tabIndex={0}
      aria-label="The whole day" aria-valuemin={lo} aria-valuemax={hi} aria-valuenow={T} aria-valuetext={fmt.clock(T)}
      aria-expanded={state.history}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onKeyDown={key}>
      <div class="slider-marks" aria-hidden="true">
        {sliderMarks(lo, hi).map((m) => (
          <i key={m.key} class={`dot-mark is-${m.kind}`} style={{ left: `${(m.left * 100).toFixed(2)}%`, '--c': m.color } as never} />
        ))}
      </div>
      <div class="slider-track"><div class="slider-fill" style={{ width: `${(f * 100).toFixed(2)}%` }} /></div>
      <div class="slider-thumb" style={{ left: `${(f * 100).toFixed(2)}%` }}><span class={`slider-bubble${edge(f)}`}>{fmt.clock(T)}</span></div>
    </div>
  );
}

/** The stretch the lower slider covers at T: the one at T, else the time before the first or after the last. */
interface Win { a: number; b: number; kind: PieceKind | null }

function winAt(list: Stretch[], T: number, lo: number, hi: number): Win {
  const st = stretchAt(list, T);
  if (st) return { a: Math.max(lo, st.start), b: Math.min(hi, st.end), kind: st.kind };
  if (!list.length) return { a: lo, b: hi, kind: null };
  if (T < list[0].start) return { a: lo, b: Math.max(lo + 1000, list[0].start), kind: null };
  // Between two pieces: the moments between them, so the slider never stops working.
  const i = list.findIndex((x) => x.start > T);
  if (i > 0) return { a: list[i - 1].end, b: Math.max(list[i - 1].end + 1000, list[i].start), kind: null };
  return { a: list[list.length - 1].end, b: Math.max(hi, list[list.length - 1].end + 1000), kind: null };
}

/** Near either end of a slider the time over its knob leans inward, so it stays on screen. */
const edge = (f: number) => (f < 0.1 ? ' at-start' : f > 0.9 ? ' at-end' : '');

/** Lines under the fine slider found too long for it (the short one shows instead). */
const tight = new Set<string>();

/** The pieces either side of the one the fine slider covers, for its arrows. */
function steps(list: Stretch[], win: Win): { prev: Stretch | null; next: Stretch | null } {
  let prev: Stretch | null = null;
  for (const x of list) {
    if (x.start < win.a - 500) prev = x;
    else if (x.start >= win.b - 500) return { prev, next: x };
  }
  return { prev, next: null };
}

/**
 * The fine slider: one piece of the day with a knob, the arrows either side
 * stepping one piece at a time. Within the piece the knob moves by how far
 * the finger slid, so pushing on past an end turns to the next or previous one.
 */
function StretchBar({ win, T, at, onSet, mine, prev, next, onPrev, onNext, center, endWord }: {
  win: Win; T: number; at: (t: number) => Win; onSet: (t: number) => void; mine: boolean;
  prev: boolean; next: boolean; onPrev: () => void; onNext: () => void;
  center: Line | null; endWord: string | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const g = useRef({ on: false, x: 0, y: 0, x0: 0, moved: false, push: 0 });
  const [drag, setDrag] = useState(false);
  const f = win.b > win.a ? clamp((T - win.a) / (win.b - win.a), 0, 1) : 1;

  const slide = (cx: number) => {
    const d = g.current;
    const r = ref.current!.getBoundingClientRect();
    const now = viewT();
    const w = at(now);
    const dx = cx - d.x;
    d.x = cx;
    const t = now + (dx * (w.b - w.a)) / r.width;
    if (t < w.b && t >= w.a) { d.push = 0; onSet(t); return; }
    d.push += dx;
    if (d.push > PUSH_PX) { d.push = 0; onSet(w.b); }
    else if (d.push < -PUSH_PX) { d.push = 0; onSet(w.a - 1000); }
    else onSet(clamp(t, w.a, w.b - 1000));
  };
  const place = (cx: number) => {
    const r = ref.current!.getBoundingClientRect();
    onSet(win.a + clamp((cx - r.left) / r.width, 0, 0.999) * (win.b - win.a));
  };
  const down = (e: PointerEvent) => {
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* lost pointer */ }
    g.current = { on: true, x: e.clientX, y: e.clientY, x0: e.clientX, moved: false, push: 0 };
  };
  const move = (e: PointerEvent) => {
    const d = g.current;
    if (!d.on) return;
    if (!d.moved) {
      const dx = Math.abs(e.clientX - d.x0), dy = Math.abs(e.clientY - d.y);
      // Up or down is a swipe on the card, not the slider.
      if (dy >= SLIDE_PX && dy > dx) { d.on = false; return; }
      if (dx < SLIDE_PX) return;
      d.moved = true;
      setDrag(true);
      if (state.playing) update({ playing: false });
      place(d.x0);
      d.x = d.x0;
    }
    slide(e.clientX);
  };
  const up = () => {
    const d = g.current;
    if (!d.on) return;
    d.on = false;
    setDrag(false);
    if (!d.moved) { if (state.playing) update({ playing: false }); place(d.x0); }
    letGo();
  };
  const cancel = () => { g.current.on = false; setDrag(false); };
  // The line between the two times: the short one when the full one doesn't fit.
  const cRef = useRef<HTMLElement>(null);
  const [, remeasured] = useState(0);
  const tooLong = center !== null && tight.has(center.full);
  useLayoutEffect(() => {
    const el = cRef.current;
    if (!el || !center || tooLong) return;
    if (el.scrollWidth > el.clientWidth + 1) { tight.add(center.full); remeasured((k) => k + 1); }
  });
  const key = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 30_000 : 5_000;
    if (e.key === 'ArrowLeft') onSet(T - step);
    else if (e.key === 'ArrowRight') onSet(T + step);
    else if (e.key === 'Home') onSet(win.a);
    else if (e.key === 'End') onSet(win.b - 1000);
    else return;
    e.preventDefault();
  };
  return (
    <div class="tl-stretch">
      <div class="tl-bar">
        <button type="button" class="round tl-step" aria-label="Previous part of the day" disabled={!prev} onClick={onPrev}><IconChevron dir="left" /></button>
        <div class={`slider stretch-slider${drag ? ' is-drag' : ''}${mine ? ' is-mine' : ''}`} ref={ref} role="slider" tabIndex={0}
          aria-label="This part of the day" aria-valuemin={win.a} aria-valuemax={win.b} aria-valuenow={T} aria-valuetext={fmt.clockSec(T)}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onKeyDown={key}>
          <div class="slider-track"><div class="slider-fill" style={{ width: `${(f * 100).toFixed(2)}%` }} /></div>
          <div class="slider-thumb" style={{ left: `${(f * 100).toFixed(2)}%` }}><span class={`slider-bubble${edge(f)}`}>{fmt.clockSec(T)}</span></div>
        </div>
        <button type="button" class="round tl-step" aria-label="Next part of the day" disabled={!next} onClick={onNext}><IconChevron dir="right" /></button>
      </div>
      <div class="tl-stretch-ends">
        <span>{fmt.clock(win.a)}</span>
        {center && <b ref={cRef}>{tooLong ? center.short : center.full}</b>}
        <span>{endWord ?? fmt.clock(win.b)}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- what's under the playhead

/** What a rider is doing at T, in words: "Run 7 · Whiskey Jack, lap 2", "Summit Express · 8 min". */
function captionOf(id: string, T: number): { title: string; sub: string | null; diff: Segment['difficulty'] | undefined } {
  const list = piecesOf(id);
  const p = pieceAt(list, T);
  if (!p) {
    const none = { sub: null, diff: undefined };
    if (!list.length) return { title: statusLine(riderNow(id), false), ...none };
    if (T < list[0].start) return { title: 'Not out yet', ...none };
    // After their last run or lift: only the last few minutes of today can be riding not sorted yet.
    if (state.date !== state.today) return { title: 'Done for the day', ...none };
    const now = riderNow(id);
    if (T >= serverNow() - UNSORTED_MS && now.look === 'riding') return { title: statusLine(now, false), ...none };
    return { title: 'Done skiing for now', ...none };
  }
  const dur = fmt.duration(p.end - p.start);
  const g = p.seg;
  switch (p.kind) {
    case 'run':
      return { title: runTitle(p), sub: `${fmt.height(g!.vertical_m)} drop · fastest ${fmt.speed(g!.top_speed_mps)} · ${dur}`, diff: g!.difficulty ?? null };
    case 'lift': return { title: `${g?.name ?? 'Lift'} · ${dur}`, sub: null, diff: undefined };
    case 'walk': return { title: `Walking · ${dur}`, sub: null, diff: undefined };
    case 'hop': return { title: `Hopping across the flats · ${dur}`, sub: null, diff: undefined };
    case 'wait': {
      const lift = liftAfter(id, p);
      return { title: lift ? `Waiting for ${lift} · ${dur}` : `Stopped · ${dur}`, sub: null, diff: undefined };
    }
    default: return { title: `Break · ${dur}`, sub: null, diff: undefined };
  }
}

/** A short stop right before a lift is its line: that lift's name, else null. */
function liftAfter(id: string, p: Piece): string | null {
  const list = piecesOf(id);
  const q = list[list.indexOf(p) + 1];
  return q && q.kind === 'lift' && q.start <= p.end ? q.seg?.name ?? null : null;
}

/** "Ben", "Ben and Theo", "3 people" (three names don't fit between the stretch's two times). */
function names(ids: string[]): string {
  const me = state.me?.rider.id;
  const n = ids.map((id) => (id === me ? 'You' : state.riders.get(id)?.name ?? 'Someone'));
  if (n.length > 2) return `${n.length} people`;
  return n.join(' and ');
}

/** A line under the fine slider, and a shorter one for when it doesn't fit. */
interface Line { full: string; short: string }

const plural = (n: number, what: string) => `${n} people ${what}`;

/** Everyone at T, under the fine slider: "Ben · Run 3 · South Look Ma", "Theo on Kestrel · Leo on
 *  Bunny Hop", "Nobody skiing · 48 min"; when it doesn't fit, "Ben · Run 3", "2 people skiing". */
function everyoneLine(T: number, win: Win): Line | null {
  if (win.kind === null) return null;
  if (win.kind === 'break') return { full: `Nobody skiing · ${fmt.duration(win.b - win.a)}`, short: 'Nobody skiing' };
  const kind = pieceAt(everyonePieces(), T)?.kind ?? win.kind;
  const who: { id: string; p: Piece }[] = [];
  for (const id of stripRiders()) {
    const p = pieceAt(piecesOf(id), T);
    if (p && (p.kind === kind || (kind === 'walk' && p.kind === 'hop'))) who.push({ id, p });
  }
  if (!who.length) return null;
  const ids = who.map((w) => w.id);
  const n = who.length;
  switch (kind) {
    case 'run': {
      if (n === 1) {
        const full = `${names(ids)} · ${runTitle(who[0].p)}`;
        return { full, short: full.split(' · ').slice(0, 2).join(' · ') };
      }
      const many = plural(n, 'skiing');
      if (n > 2) return { full: many, short: many };
      // Two: together on one run, or each on their own.
      const [a, b] = who.map((w) => w.p.seg?.name ?? null);
      if (a && a === b) return { full: `${names(ids)} on ${a}`, short: `${names(ids)} skiing` };
      if (a && b) return { full: `${names([ids[0]])} on ${a} · ${names([ids[1]])} on ${b}`, short: many };
      return { full: many, short: many };
    }
    case 'lift': {
      const lift = who[0].p.seg?.name;
      const short = n === 1 ? `${names(ids)} on a lift` : plural(n, 'on lifts');
      return { full: lift && who.every((w) => w.p.seg?.name === lift) ? `${names(ids)} on ${lift}` : `${names(ids)} on lifts`, short };
    }
    case 'walk': case 'hop': return { full: `${names(ids)} walking`, short: n === 1 ? `${names(ids)} walking` : plural(n, 'walking') };
    case 'wait': {
      const lift = liftAfter(who[0].id, who[0].p);
      const full = lift && who.every((w) => liftAfter(w.id, w.p) === lift) ? `${names(ids)} waiting for ${lift}` : `${names(ids)} stopped`;
      return { full, short: n === 1 ? `${names(ids)} waiting` : plural(n, 'waiting') };
    }
    default: return null;
  }
}

// ---------------------------------------------------------------- the two views

/** A face or a row: that rider's day, at the spot tapped (a run near it from its start). */
function pickRow(id: string, t: number | null, run: Piece | null) {
  if (run) { showStretch(id, run); return; }
  update({ selected: id, panel: null, trail: null, playing: false });
  if (t !== null) setViewTime(t, true);
  else follow([id]);
}

/** The rider whose day the timeline last opened, and the map's hand moves then:
 *  back to everyone pulls the map out to them unless it was moved by hand since. */
let oneShown: string | null = null;
let movesAtOne = 0;

export function backToEveryone() {
  if (viewerMoveCount() === movesAtOne) showEveryone();
  else closeRider();
}

/** A quick swipe down on the bottom card folds the history; up opens it (the time stays).
 *  A swipe that scrolled everyone's rows is a scroll. */
function useCardSwipe(ref: { current: HTMLElement | null }, on: boolean) {
  useEffect(() => {
    const card = ref.current?.closest('.bottom') as HTMLElement | null;
    if (!card || !on) return;
    let g: { x: number; y: number; t: number; sc: HTMLElement | null; top: number } | null = null;
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1) { g = null; return; }
      const t = e.touches[0];
      const sc = (e.target as Element | null)?.closest?.('.ev-scroll') as HTMLElement | null;
      g = { x: t.clientX, y: t.clientY, t: performance.now(), sc, top: sc?.scrollTop ?? 0 };
    };
    const end = (e: TouchEvent) => {
      const d = g;
      g = null;
      if (!d || e.changedTouches.length !== 1) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - d.x, dy = t.clientY - d.y;
      if (performance.now() - d.t > 700 || Math.abs(dy) < SWIPE_PX || Math.abs(dy) < 2 * Math.abs(dx)) return;
      const sc = d.sc;
      if (sc && sc.scrollHeight > sc.clientHeight + 1) {
        const max = sc.scrollHeight - sc.clientHeight - 1;
        if (sc.scrollTop !== d.top || (dy > 0 ? d.top > 0 : d.top < max)) return;
      }
      if (dy > 0 && state.history) update({ history: false });
      else if (dy < 0 && !state.history) update({ history: true });
    };
    const cancel = () => { g = null; };
    card.addEventListener('touchstart', start, { passive: true });
    card.addEventListener('touchend', end, { passive: true });
    card.addEventListener('touchcancel', cancel, { passive: true });
    return () => {
      card.removeEventListener('touchstart', start);
      card.removeEventListener('touchend', end);
      card.removeEventListener('touchcancel', cancel);
    };
  }, [on]);
}

export function Timeline({ rows = false }: { rows?: boolean }) {
  const s = useStore();
  const root = useRef<HTMLDivElement>(null);
  const [lo, hiNow] = dayRange();
  const today = s.date === s.today;
  // Today's end moves with the clock: drawn to the minute, so the rows aren't redrawn every frame.
  const hi = today ? Math.max(lo + 60_000, Math.ceil(hiNow / 60_000) * 60_000) : hiNow;
  const live = isLive() && today;
  const T = live ? hiNow : clamp(viewT(), lo, hiNow);
  const ids = rows ? stripRiders() : [];
  const strip = rows && ids.length > 0;
  const open = strip && s.history;
  const one = open && s.selected && s.riders.has(s.selected) ? s.selected : null;
  const sel = s.selected && s.riders.has(s.selected) ? s.selected : null;
  if (sel !== oneShown) { oneShown = sel; if (sel) movesAtOne = viewerMoveCount(); }
  useCardSwipe(root, strip && !live);

  // With no signal the live end is the last word anyone sent.
  const quiet = live && (!s.online || s.stream === 'retrying');
  let lastT = 0;
  if (quiet) for (const ls of s.lastSeen.values()) lastT = Math.max(lastT, ls.t);
  const clock = quiet && lastT ? fmt.clock(lastT) : fmt.clock(live ? serverNow() : T);
  // The day's name is in the top bar; the clock only needs a word while loading or offline.
  const label = s.dayLoading ? 'Loading the day' : quiet && lastT ? 'Last update' : '';
  // The day is over: its highlights a tap away (in place of LIVE, which says little by then).
  const hl = highlightsReady();
  // Moved back in time (or to another day): the way back, always in the same spot.
  // Nobody skiing today: there is no live to go back to.
  const back = !live && canGoLive() && !atHome();
  const backBtn = <button class="live-btn is-lit" onClick={backToLive}><i />Back to live</button>;

  const put = (t: number) => scrubTo(clamp(t, lo, today ? hiNow - 1000 : hi));
  const putOne = (t: number) => setViewTime(clamp(t, lo, today ? hiNow - 1000 : hi), true);
  const stretches = open ? stretchesOf(one) : [];
  const at = (t: number) => winAt(stretches, t, lo, hiNow);
  const win = open ? at(T) : null;
  const { prev, next } = win ? steps(stretches, win) : { prev: null, next: null };
  const jump = (x: Stretch | null) => {
    if (!x) return;
    if (one) { showStretch(one, x); return; }
    update({ playing: false });
    scrubTo(x.start);
  };
  const endWord = win && today && win.b >= hiNow ? 'Now' : null;

  const play = (
    <button class="round dark tl-play" aria-label={live ? 'Replay the day' : s.playing ? 'Pause the replay' : 'Play the replay'} aria-pressed={!live && s.playing}
      onClick={togglePlay}>
      {!live && s.playing ? <IconPause /> : <IconPlay />}
    </button>
  );

  let top: JSX.Element;
  if (one) {
    top = (
      <div class="tl-head" key="head">
        <div class="tl-left">{play}<div class="tl-time"><b>{clock}</b>{label && <small>{label}</small>}</div></div>
        {back && backBtn}
        <button type="button" class="icon-btn" aria-label="Back to everyone" onClick={backToEveryone}><IconClose size={18} /></button>
      </div>
    );
  } else {
    top = (
      <div class="tl-head" key="head">
        <div class="tl-left">{play}<div class="tl-time"><b>{clock}</b>{label && <small>{label}</small>}</div></div>
        {/* A finished day at rest: its highlights a tap away. Moved back in time, Back to live has the spot. */}
        {hl && !s.playing && (!back || s.viewTime === null) && <button class="hl-btn" onClick={() => playHighlights()}>Highlights</button>}
        {back ? backBtn : live && !hl && !quiet ? <span class="live-word" aria-label="Showing live"><i />LIVE</span> : null}
      </div>
    );
  }

  let history: JSX.Element | null = null;
  if (open && win) {
    const r = one ? s.riders.get(one)! : null;
    const cap = one ? captionOf(one, T) : null;
    const marks = dayMarks(lo, hi);
    history = (
      <div class="tl-history" key="history" style={r ? { '--c': r.color } as never : undefined}>
        <StretchBar win={win} T={T} at={at} onSet={one ? putOne : put} mine={!!one}
          prev={!!prev} next={!!next} onPrev={() => jump(prev)} onNext={() => jump(next)}
          center={one ? null : everyoneLine(T, win)} endWord={endWord} />
        {one ? (
          <>
            <Everyone lo={lo} hi={hi} T={T} only={one} big marks={marks.filter((m) => m.riderId === one)} win={win.kind ? [win.a, win.b] : null}
              onPick={(id, t, run) => (t === null ? openRiderCard(id) : pickRow(id, t, run))} onScrub={(t) => { update({ playing: false }); putOne(t); }} />
            <div class="one-what">
              <b>{cap!.diff !== undefined && <DiffMark d={cap!.diff} />}<span>{cap!.title}</span></b>
              {cap!.sub && <small>{cap!.sub}</small>}
            </div>
          </>
        ) : (
          <Everyone lo={lo} hi={hi} T={T} marks={marks} win={win.kind ? [win.a, win.b] : null} onPick={pickRow}
            onScrub={(t) => { update({ playing: false }); put(t); }} />
        )}
      </div>
    );
  }

  return (
    <div class={`tl${strip ? ' has-rows' : ''}${open ? ' is-open' : ''}`} ref={root}>
      {top}
      {history}
      {/* The same element as the history opens over it, so a slide carries on. */}
      <div class="tl-day" key="day">
        {strip || live
          ? <HistorySlider lo={lo} hi={hi} T={T} live={live} onSet={one ? putOne : put} />
          : <div class="tl-day-fill" />}
      </div>
      {/* With the history open its rows carry the hours (CSS hides these once the finger lifts). */}
      <div class="tl-ends" key="ends"><span>{fmt.clock(lo)}</span><span>{today ? 'Now' : fmt.clock(hi)}</span></div>
    </div>
  );
}

/**
 * The timeline folded into one row, under Start skiing and the stopped cards:
 * Replay, and the day so far to slide back through. Touching either goes back
 * in time, and the bottom card opens the full timeline; LIVE brings the card back.
 */
export function TimelineMini() {
  const s = useStore();
  const [lo, hi] = dayRange();
  if (s.phase !== 'ready' || !s.date || !(hi > lo)) return null;
  return (
    <div class="tl-mini">
      <button class="round small" aria-label="Replay the day" onClick={togglePlay}><IconPlay /></button>
      <div class="tl-mini-track">
        <DaySlider lo={lo} hi={hi} />
      </div>
    </div>
  );
}

/** Today so far as a plain slider, its right-hand end now: sliding it goes back in time. */
function DaySlider({ lo, hi }: { lo: number; hi: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  const at = (x: number) => {
    const r = ref.current!.getBoundingClientRect();
    setViewTime(lo + clamp((x - r.left) / r.width, 0, 1) * (hi - lo));
  };
  return (
    <div class={`slider is-live${on ? ' is-drag' : ''}`} ref={ref} role="slider" tabIndex={0} aria-label="Today so far"
      aria-valuemin={lo} aria-valuemax={hi} aria-valuenow={hi} aria-valuetext="Now"
      onKeyDown={(e) => { if (e.key === 'ArrowLeft') { setViewTime(hi - 60_000); e.preventDefault(); } }}
      onPointerDown={(e) => { try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* lost */ } update({ playing: false }); setOn(true); at(e.clientX); }}
      onPointerMove={(e) => { if (on) at(e.clientX); }}
      onPointerUp={() => setOn(false)} onPointerCancel={() => setOn(false)}>
      <div class="slider-track"><div class="slider-fill" style={{ width: '100%' }} /></div>
      <div class="slider-thumb" style={{ left: '100%' }} />
    </div>
  );
}

/** On mobile data the map isn't saved on its own: offer it, with its size. */
export function SaveOffer() {
  const s = useStore();
  const pkg = s.pkg;
  if (!pkg || s.mountains || !s.offerSave || s.offerSave !== pkgKey(pkg) || s.savedPackages.has(pkgKey(pkg)) || s.phase !== 'ready') return null;
  const saving = s.saving === pkgKey(pkg);
  return (
    <button class="banner glass save-pill" disabled={saving} onClick={() => void cachePackage(pkg, { announce: true })}>
      {!saving && <IconDownload size={16} />}
      <span>{saving ? 'Saving the map for no signal' : 'Save the map for no signal'}</span>
    </button>
  );
}

/** While looking back: how many are out riding right now. */
export function RidingNow() {
  const s = useStore();
  const live = isLive() && s.date === s.today;
  if (live || s.phase !== 'ready' || !canGoLive()) return null;
  const n = ridingNowCount();
  // The timeline's Back to live is the way back; this only shows over the
  // highlights (which have no timeline) when someone is out riding again.
  if (!s.highlights || n === 0) return null;
  return (
    <button class="banner glass riding-now" onClick={() => { update({ playing: false }); goLive(); }}>
      <i class={n ? 'on' : ''} />
      <span>{n === 0 ? 'Nobody riding right now' : `${n} riding now`}</span>
      <b>Jump to now</b>
    </button>
  );
}

