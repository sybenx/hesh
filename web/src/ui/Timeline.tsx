// The day's timeline, at the bottom while looking back at a day: someone's
// whole day (runs, lifts, walks and breaks, dayline.ts), not only the runs.
//
// Two sliders, each with a knob:
// - the whole day, with the day's photos, messages, bookmarks and moments
//   over it (a tap opens one);
// - under it, one stretch at a time (a run, a lift ride, a walk, a stop or a
//   break), so a finger's width is seconds. Pushing on past either end moves
//   to the next or previous stretch; the arrows jump run to run.
// Everyone: the day slider sits over one row per rider with their whole day
// (lined up with it), an overview to tap (a run there opens that rider at
// that run), and the stretch slider comes under the rows. One person
// (the rider tapped, state.selected): their day drawn in the top slider, and
// a line saying what they're doing at the time shown ("Run 7 · Whiskey Jack,
// lap 2", "Waiting for Avanti · 5 min").
//
// Play goes through the whole day: runs at RUN_RATE, lifts and walks faster,
// breaks squeezed to a moment (the speeds are in dayline.ts). Live, the
// timeline is only Play and LIVE; the rider strip is under it.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Segment } from '../api';
import { bookmarksOf } from '../bookmarks';
import { everyonePieces, pieceAt, piecesOf, playAdvance, playFrom, resetPlay, runsOf, runTitle, RUN_RATE, stretchAt, stretchesOf, UNSORTED_MS, type Piece, type PieceKind, type Stretch } from '../dayline';
import { finishHighlights, highlightStep, highlightsReady, playHighlights } from '../highlights';
import { goLive } from '../live';
import { follow, noteScrub, reframeStretch, setAutoCamera } from '../map/follow';
import { cachePackage, pkgKey } from '../offline';
import { dayRange, riderNow, ridingNowCount } from '../replay';
import { isLive, serverNow, state, update, viewT } from '../store';
import { dayName } from '../time';
import { Avatar, useStore } from './common';
import { showFollowRiders } from './Controls';
import { Everyone, MarkFace, Pieces, runCount, stripRiders, useWidth, type StripMark } from './Everyone';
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
/** Marks on the day's slider closer than this (px) show as the first of them. */
const MARK_GAP_PX = 20;

/** Today or a trip day someone can go live from. */
function canGoLive() {
  return (!!state.today && state.days.includes(state.today)) || state.trips.some((t) => t.status === 'current');
}

/** Move the map's time; at the right-hand end of today, back to live.
 *  `keepFollow`: the camera stays on the one rider it was asked to follow,
 *  or moves to the rider whose day is open and stays on them. */
export function setViewTime(t: number, keepFollow = false) {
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
export function showStretch(id: string, p: Piece) {
  update({ selected: id, viewTime: p.start, playing: false, panel: null, trail: null, following: false, followIds: [], followAuto: false, highlights: null });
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
  const today = state.date === state.today;
  resetPlay();
  update({ playing: true, viewTime: playFrom(state.viewTime, state.selected, today) });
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
  return out;
}

// ---------------------------------------------------------------- the two sliders

/** Marks closer together than `gap` (ms), whoever's they are, show as the first of them. */
function spaced(marks: StripMark[], gap: number): StripMark[] {
  const out: StripMark[] = [];
  let at = -Infinity;
  for (const m of [...marks].sort((a, b) => a.t - b.t)) {
    if (m.t - at < gap) continue;
    at = m.t;
    out.push(m);
  }
  return out;
}

/**
 * The whole day as a slider with a knob, the day's marks over it. `list`:
 * one rider's day drawn in the track (else a plain bar filled up to the
 * knob); `win`: the lower slider's stretch, outlined. `rows`: everyone's rows
 * are right under it, so it lines up with their day, past the names.
 */
function DayBar({ lo, hi, T, marks, list, win, onSet, rows = false }: {
  lo: number; hi: number; T: number; marks: StripMark[]; list: Piece[] | null; rows?: boolean;
  win: [number, number] | null; onSet: (t: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const w = useWidth(ref);
  const [drag, setDrag] = useState(false);
  const x = (t: number) => clamp((t - lo) / Math.max(1, hi - lo), 0, 1);
  const pct = (t: number) => `${(x(t) * 100).toFixed(3)}%`;
  const marksKey = marks.map((m) => m.key).join();
  const top = useMemo(() => {
    const gap = (MARK_GAP_PX / Math.max(1, w)) * (hi - lo);
    return (
      <div class="day-marks">
        {spaced(marks.filter((m) => m.t >= lo && m.t <= hi), gap).map((m) => (
          <button key={m.key} type="button" class={`day-mark is-${m.kind ?? 'moment'}`} style={{ left: pct(m.t) }} aria-label={m.label}
            onClick={() => m.open?.()}>
            <MarkFace m={m} />
          </button>
        ))}
      </div>
    );
  }, [marksKey, lo, hi, w]);
  const day = useMemo(() => list && (
    <Pieces list={list} left={pct} width={(a, b) => `${((x(b) - x(a)) * 100).toFixed(3)}%`} px={() => 0} breakPx={Infinity} />
  ), [list, lo, hi]);

  const at = (cx: number) => {
    const r = ref.current!.getBoundingClientRect();
    onSet(lo + clamp((cx - r.left) / r.width, 0, 1) * (hi - lo));
  };
  const down = (e: PointerEvent) => {
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* lost pointer */ }
    if (state.playing) update({ playing: false });
    setDrag(true);
    at(e.clientX);
  };
  const up = () => { if (!drag) return; setDrag(false); letGo(); };
  const key = (e: KeyboardEvent) => {
    const step = (e.shiftKey ? 10 : 1) * 60_000;
    if (e.key === 'ArrowLeft') onSet(T - step);
    else if (e.key === 'ArrowRight') onSet(T + step);
    else if (e.key === 'Home') onSet(lo);
    else if (e.key === 'End') onSet(hi);
    else return;
    e.preventDefault();
  };
  const f = x(T);
  return (
    <div class={`day-bar${rows ? ' over-rows' : ''}`}>
      {top}
      <div class={`slider day-slider${drag ? ' is-drag' : ''}`} ref={ref} role="slider" tabIndex={0}
        aria-label="The whole day" aria-valuemin={lo} aria-valuemax={hi} aria-valuenow={T} aria-valuetext={fmt.clock(T)}
        onPointerDown={down} onPointerMove={(e) => { if (drag) at(e.clientX); }} onPointerUp={up} onPointerCancel={up} onKeyDown={key}>
        {list
          ? <div class="slider-track has-day">{day}</div>
          : <div class="slider-track"><div class="slider-fill" style={{ width: `${(f * 100).toFixed(2)}%` }} /></div>}
        {win && <span class="day-win" style={{ left: pct(win[0]), width: `${((x(win[1]) - x(win[0])) * 100).toFixed(3)}%` }} />}
        <div class="slider-thumb" style={{ left: `${(f * 100).toFixed(2)}%` }}><span class="slider-bubble">{fmt.clock(T)}</span></div>
      </div>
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
  return { a: list[list.length - 1].end, b: Math.max(hi, list[list.length - 1].end + 1000), kind: null };
}

/**
 * One stretch as a slider with a knob, the arrows either side jumping run to
 * run. Within the stretch the knob moves by how far the finger slid, so
 * pushing on past an end turns to the next or previous stretch.
 */
function StretchBar({ win, T, at, onSet, mine, prev, next, onPrev, onNext, center, endWord }: {
  win: Win; T: number; at: (t: number) => Win; onSet: (t: number) => void; mine: boolean;
  prev: boolean; next: boolean; onPrev: () => void; onNext: () => void;
  center: string | null; endWord: string | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const g = useRef({ on: false, x: 0, push: 0 });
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
  const down = (e: PointerEvent) => {
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* lost pointer */ }
    if (state.playing) update({ playing: false });
    g.current = { on: true, x: e.clientX, push: 0 };
    setDrag(true);
    const r = ref.current!.getBoundingClientRect();
    onSet(win.a + clamp((e.clientX - r.left) / r.width, 0, 0.999) * (win.b - win.a));
  };
  const up = () => { if (!g.current.on) return; g.current.on = false; setDrag(false); letGo(); };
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
        <button type="button" class="round tl-step" aria-label="Previous run" disabled={!prev} onClick={onPrev}><IconChevron dir="left" /></button>
        <div class={`slider stretch-slider${drag ? ' is-drag' : ''}${mine ? ' is-mine' : ''}`} ref={ref} role="slider" tabIndex={0}
          aria-label="This part of the day" aria-valuemin={win.a} aria-valuemax={win.b} aria-valuenow={T} aria-valuetext={fmt.clockSec(T)}
          onPointerDown={down} onPointerMove={(e) => { if (g.current.on) slide(e.clientX); }} onPointerUp={up} onPointerCancel={up} onKeyDown={key}>
          <div class="slider-track"><div class="slider-fill" style={{ width: `${(f * 100).toFixed(2)}%` }} /></div>
          <div class="slider-thumb" style={{ left: `${(f * 100).toFixed(2)}%` }}><span class="slider-bubble">{fmt.clockSec(T)}</span></div>
        </div>
        <button type="button" class="round tl-step" aria-label="Next run" disabled={!next} onClick={onNext}><IconChevron dir="right" /></button>
      </div>
      <div class="tl-stretch-ends">
        <span>{fmt.clock(win.a)}</span>
        {center && <b>{center}</b>}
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

/** Everyone at T, under the lower slider: "Ben · Run 3 · South Look Ma", "Ben and DUNK skiing", "Nobody skiing · 48 min". */
function everyoneLine(T: number, win: Win): string | null {
  if (win.kind === null) return null;
  if (win.kind === 'break') return `Nobody skiing · ${fmt.duration(win.b - win.a)}`;
  const kind = pieceAt(everyonePieces(), T)?.kind ?? win.kind;
  const who: { id: string; p: Piece }[] = [];
  for (const id of stripRiders()) {
    const p = pieceAt(piecesOf(id), T);
    if (p && (p.kind === kind || (kind === 'walk' && p.kind === 'hop'))) who.push({ id, p });
  }
  if (!who.length) return null;
  const ids = who.map((w) => w.id);
  switch (kind) {
    case 'run': return who.length === 1 ? `${names(ids)} · ${runTitle(who[0].p)}` : `${names(ids)} skiing`;
    case 'lift': {
      const lift = who[0].p.seg?.name;
      return lift && who.every((w) => w.p.seg?.name === lift) ? `${names(ids)} on ${lift}` : `${names(ids)} on lifts`;
    }
    case 'walk': case 'hop': return `${names(ids)} walking`;
    case 'wait': {
      const lift = liftAfter(who[0].id, who[0].p);
      return lift && who.every((w) => liftAfter(w.id, w.p) === lift) ? `${names(ids)} waiting for ${lift}` : `${names(ids)} stopped`;
    }
    default: return null;
  }
}

// ---------------------------------------------------------------- the two views

/** "Follow whoever's skiing": the camera picks who to show (map/director.ts); remembered on this device. */
function FollowRiders({ on }: { on: boolean }) {
  return (
    <button class={`hl-btn${on ? ' on' : ''}`} aria-pressed={on} onClick={() => setAutoCamera(!on)}>
      Follow whoever's skiing
    </button>
  );
}

/** A face or a row: that rider's day, at the spot tapped (a run near it from its start). */
function pickRow(id: string, t: number | null, run: Piece | null) {
  if (run) { showStretch(id, run); return; }
  update({ selected: id, panel: null, trail: null, playing: false });
  if (t !== null) setViewTime(t, true);
  else follow([id]);
}

/** One rider's whole day, tapped open from everyone's. */
function OnePerson({ id, lo, hi, hiNow, T, today }: { id: string; lo: number; hi: number; hiNow: number; T: number; today: boolean }) {
  const s = state;
  const r = s.riders.get(id)!;
  const me = s.me?.rider.id;
  const list = piecesOf(id);
  const runs = runsOf(id);
  const stretches = stretchesOf(id);
  const at = (t: number) => winAt(stretches, t, lo, hiNow);
  const win = at(T);
  const prev = [...runs].reverse().find((p) => p.start < T - 2000) ?? null;
  const next = runs.find((p) => p.start > T + 500) ?? null;
  const cap = captionOf(id, T);
  const marks = dayMarks(lo, hi).filter((m) => m.riderId === id);
  const put = (t: number) => setViewTime(clamp(t, lo, today ? hiNow - 1000 : hi), true);
  return (
    <div class="tl tl-one" style={{ '--c': r.color } as never}>
      <div class="one-head">
        <button type="button" class="one-who" onClick={() => openRiderCard(id)} aria-label={`${r.name}: more`}>
          <Avatar r={r} size={30} />
          <span class="one-name"><b>{id === me ? 'You' : r.name}</b><small>{runCount(runs.length)}</small></span>
        </button>
        <span class="one-clock">{fmt.clock(T)}</span>
        <button type="button" class="icon-btn" aria-label="Back to everyone" onClick={closeRider}><IconClose size={18} /></button>
      </div>
      <DayBar lo={lo} hi={hi} T={T} marks={marks} list={list} win={win.kind ? [win.a, win.b] : null} onSet={put} />
      <StretchBar win={win} T={T} at={at} onSet={put} mine
        prev={!!prev} next={!!next} onPrev={() => prev && showStretch(id, prev)} onNext={() => next && showStretch(id, next)}
        center={null} endWord={today && win.b >= hiNow ? 'Now' : null} />
      <div class="one-cap">
        <button class="round dark" aria-label={s.playing ? 'Pause the replay' : 'Play the replay'} aria-pressed={s.playing} onClick={togglePlay}>
          {s.playing ? <IconPause /> : <IconPlay />}
        </button>
        <div class="one-what">
          <b>{cap.diff !== undefined && <DiffMark d={cap.diff} />}<span>{cap.title}</span></b>
          {cap.sub && <small>{cap.sub}</small>}
        </div>
      </div>
    </div>
  );
}

export function Timeline({ rows = false }: { rows?: boolean }) {
  const s = useStore();
  const [lo, hiNow] = dayRange();
  const today = s.date === s.today;
  // Today's end moves with the clock: drawn to the minute, so the rows aren't redrawn every frame.
  const hi = today ? Math.max(lo + 60_000, Math.ceil(hiNow / 60_000) * 60_000) : hiNow;
  const live = isLive() && today;
  const T = live ? hiNow : clamp(viewT(), lo, hiNow);
  const ids = rows ? stripRiders() : [];
  const one = !live && rows && s.selected && s.riders.has(s.selected) ? s.selected : null;
  if (one) return <OnePerson id={one} lo={lo} hi={hi} hiNow={hiNow} T={T} today={today} />;

  // With no signal the live end is the last word anyone sent.
  const quiet = live && (!s.online || s.stream === 'retrying');
  let lastT = 0;
  if (quiet) for (const ls of s.lastSeen.values()) lastT = Math.max(lastT, ls.t);
  const clock = quiet && lastT ? fmt.clock(lastT) : fmt.clock(live ? serverNow() : T);
  // The day's name only when it isn't today (LIVE and Back to live say the rest).
  const label = s.dayLoading ? 'Loading the day' : quiet && lastT ? 'Last update' : !today && s.date ? dayName(s.date, s.today, 'short') : '';
  const strip = rows && ids.length > 0;
  // The day is over: its highlights a tap away (in place of LIVE, which says little by then).
  const hl = highlightsReady();
  // One rider followed by choice (the chip at the top names them, its X ends it):
  // Follow the action waits till then, so the two never sit side by side.
  const chosen = s.following && !s.followAuto && s.followIds.length > 0;
  // Live, a rider has Follow me on the map; Follow the action is for people watching.
  const followBtn = showFollowRiders(s.autoCamera) && !!s.pkg && !(s.highlights && !s.highlights.done) && !chosen && !(live && s.me && !s.autoCamera);
  const back = strip && !live;
  const stretches = back ? stretchesOf(null) : [];
  const at = (t: number) => winAt(stretches, t, lo, hiNow);
  const win = back ? at(T) : null;
  const runStretches = stretches.filter((x) => x.kind === 'run');
  const prev = [...runStretches].reverse().find((x) => x.start < T - 2000) ?? null;
  const next = runStretches.find((x) => x.start > T + 500) ?? null;
  const put = (t: number) => scrubTo(clamp(t, lo, today ? hiNow - 1000 : hi));
  const jump = (x: Stretch | null) => { if (!x) return; update({ playing: false }); scrubTo(x.start); };
  return (
    <div class={`tl${strip ? ' has-rows' : ''}`}>
      <div class="tl-head">
        <div class="tl-left">
          <button class="round dark" aria-label={live ? 'Replay the day' : s.playing ? 'Pause the replay' : 'Play the replay'} aria-pressed={!live && s.playing}
            onClick={togglePlay}>
            {!live && s.playing ? <IconPause /> : <IconPlay />}
          </button>
          <div class="tl-time"><b>{clock}</b>{label && <small>{label}</small>}</div>
        </div>
        {/* Not while offline or loading: the dots aren't moving, and the clock needs its word. */}
        {live && !label && followBtn && <FollowRiders on={s.autoCamera} />}
        {live && hl ? (
          <button class="hl-btn" onClick={() => playHighlights()}>Highlights</button>
        ) : live ? (
          quiet ? null : <span class="live-word" aria-label="Showing live"><i />LIVE</span>
        ) : canGoLive() ? (
          <button class="live-btn is-lit" onClick={() => { update({ playing: false }); goLive(); }}><i />Back to live</button>
        ) : null}
      </div>
      {/* Looking back there's no room beside the clock: the chips get a row of their own. */}
      {!live && ((!s.playing && hl) || followBtn) && (
        <div class="tl-chips">
          {!s.playing && hl && <button class="hl-btn" onClick={() => playHighlights()}>Highlights</button>}
          {followBtn && <FollowRiders on={s.autoCamera} />}
        </div>
      )}
      {back && win && (
        <>
          {/* The whole day over everyone's rows (lined up with them), then the stretch the rows outline. */}
          <DayBar lo={lo} hi={hi} T={T} marks={dayMarks(lo, hi)} list={null} win={null} onSet={put} rows />
          <Everyone lo={lo} hi={hi} T={T} win={win.kind ? [win.a, win.b] : null} onPick={pickRow} />
          <StretchBar win={win} T={T} at={at} onSet={put} mine={false}
            prev={!!prev} next={!!next} onPrev={() => jump(prev)} onNext={() => jump(next)}
            center={everyoneLine(T, win)} endWord={today && win.b >= hiNow ? 'Now' : null} />
        </>
      )}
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

/** Under the timeline while looking back: the day so far, and its photos. */
export function ReplayActions() {
  const s = state;
  const n = s.media.size;
  const today = s.date === s.today;
  if (!s.me && !(n && s.mediaZipUrl)) return null;
  return (
    <div class="card-actions">
      {s.me && (
        <button class="btn" onClick={() => update({ panel: 'you' })}>
          {today ? 'Your day so far' : 'Your day'}
        </button>
      )}
      {n > 0 && s.mediaZipUrl && (
        <a class="btn" href={s.mediaZipUrl} download><IconDownload size={18} /> Save {n === 1 ? 'the photo' : `${n} photos`}</a>
      )}
    </div>
  );
}

/** On mobile data the map isn't saved on its own: offer it, with its size. */
export function SaveOffer() {
  const s = useStore();
  const pkg = s.pkg;
  if (!pkg || !s.offerSave || s.offerSave !== pkgKey(pkg) || s.savedPackages.has(pkgKey(pkg)) || s.phase !== 'ready') return null;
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

