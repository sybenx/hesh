// The day's timeline, at the bottom while looking back at a day: someone's
// whole day (runs, lifts, walks and breaks, dayline.ts), not only the runs.
//
// - Everyone: Play, the clock, Back to live; a band that slides under a fixed
//   playhead at the riders' own pace (drag it to move through the day, the
//   camera following whoever is on a run); under it one row per rider with
//   their whole day, an overview to tap, never to drag (a run at that scale is
//   a few pixels). A tap on a row opens that rider.
// - One person (the rider tapped, state.selected): their whole day in a thin
//   strip, a bigger band with their runs numbered, and a line saying what
//   they're doing at the time shown ("Run 7 · Whiskey Jack, lap 2").
//
// Play goes through the whole day: runs at RUN_RATE, lifts and walks faster,
// breaks squeezed to a moment (the speeds are in dayline.ts). Live, the
// timeline is only Play and LIVE; the rider strip is under it.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Segment } from '../api';
import { bookmarksOf } from '../bookmarks';
import { everyonePieces, pieceAt, piecesOf, playAdvance, playFrom, resetPlay, runsOf, runStarts, runTitle, RUN_RATE, UNSORTED_MS, type Piece } from '../dayline';
import { finishHighlights, highlightStep, highlightsReady, playHighlights } from '../highlights';
import { goLive } from '../live';
import { follow, noteScrub, setAutoCamera } from '../map/follow';
import { fitPoints } from '../map/map';
import { cachePackage, packageBytes, pkgKey, sizeLabel } from '../offline';
import { dayRange, idxAt, riderNow, ridingNowCount } from '../replay';
import { isLive, serverNow, state, update, viewT } from '../store';
import { dayName } from '../time';
import { Avatar, useStore } from './common';
import { showFollowRiders } from './Controls';
import { Everyone, MarkFace, Pieces, runCount, stripRiders, thinMarks, type StripMark } from './Everyone';
import { fmt, statusLine } from './format';
import { IconChevron, IconClose, IconDownload, IconPause, IconPlay } from './icons';
import { momentText } from './MomentCard';
import { closeRider, openRiderCard } from './RiderSheet';
import { DiffMark } from './TrailCard';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

/** The band's scale: this many px per minute of the day, so a five-minute run is a thumb wide. */
const PX_PER_MIN = 12;
const K = PX_PER_MIN / 60_000;
/** A finger moving less than this (px) is a tap. */
const TAP_PX = 6;
/** A drag faster than this (px per ms) stops at the next run's start, so a run can't be skipped... */
const FAST_DRAG = 0.5;
/** ...and goes on past it once the finger has moved on this far (px). */
const SNAP_HOLD_PX = 60;
/** Let go this close to now (ms) on today: back to live. */
const LIVE_SNAP_MS = 5_000;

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

/** Dragging everyone's band: the time moves, and the camera goes with whoever is on a run. */
function scrubTo(t: number) {
  const [lo, hi] = dayRange();
  noteScrub();
  update({ viewTime: Math.round(clamp(t, lo, hi)) });
}

/** The rider's track over a stretch, for framing it on the map. */
function trackPoints(id: string, a: number, b: number): [number, number][] {
  const tr = state.tracks.get(id);
  if (!tr) return [];
  const out: [number, number][] = [];
  const i0 = Math.max(0, idxAt(tr.t, a));
  const i1 = Math.min(tr.t.length - 1, idxAt(tr.t, b) + 1);
  const step = Math.max(1, Math.floor((i1 - i0) / 200));
  for (let i = i0; i <= i1; i += step) out.push([tr.lon[i], tr.lat[i]]);
  if (i1 >= i0) out.push([tr.lon[i1], tr.lat[i1]]);
  return out;
}

/** Open a rider's day at one stretch (a run, a lift, a walk): paused at its
 *  start, the map framing it; dragging or Play then follows them. */
export function showStretch(id: string, p: Piece) {
  update({ selected: id, viewTime: p.start, playing: false, panel: null, trail: null, following: false, followIds: [], followAuto: false, highlights: null });
  // Once the card has settled at its new height.
  requestAnimationFrame(() => requestAnimationFrame(() => fitPoints(trackPoints(id, p.start, p.end))));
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

// ---------------------------------------------------------------- the band

interface Lane { id: string; color: string; list: Piece[] }

/**
 * The band: the day sliding under a fixed playhead at PX_PER_MIN. Dragging
 * moves the time at the riders' own pace; a fast drag stops at each run's
 * start. `one`: one rider's band (tall, numbered runs, marks above), else a
 * thin lane per rider.
 */
function Band({ lanes, lo, hi, T, today, one, marks, snaps, note, onMove, onTap, onWidth }: {
  lanes: Lane[]; lo: number; hi: number; T: number; today: boolean; one: boolean;
  marks: StripMark[]; snaps: number[]; note: string | null;
  onMove: (t: number) => void;
  onTap: (t: number, laneId: string | null) => void;
  onWidth?: (px: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const g = useRef({ on: false, x0: 0, x: 0, ts: 0, moved: false, hold: null as null | { dir: number; acc: number } });
  const [drag, setDrag] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || !onWidth) return;
    const ro = new ResizeObserver(() => onWidth(el.clientWidth));
    ro.observe(el);
    onWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const left = (t: number) => `${((t - lo) * K).toFixed(1)}px`;
  const width = (a: number, b: number) => `${(Math.max(0, b - a) * K).toFixed(1)}px`;
  const px = (a: number, b: number) => (b - a) * K;
  const marksKey = marks.map((m) => m.key).join();
  const inner = useMemo(() => (
    <>
      {lanes.map((l) => (
        <div key={l.id} class="band-lane" style={{ '--c': l.color } as never}>
          <Pieces list={l.list} left={left} width={width} px={px} numbers={one} breakPx={one ? 44 : Infinity} />
        </div>
      ))}
      {one && (
        <div class="band-marks">
          {thinMarks(marks, 14 / K).map((m) => (
            <button key={m.key} type="button" class={`band-mark is-${m.kind ?? 'moment'}`} style={{ left: left(m.t) }} aria-label={m.label}
              onClick={(e) => { e.stopPropagation(); m.open?.(); }}>
              <MarkFace m={m} />
            </button>
          ))}
        </div>
      )}
      {today && <span class="band-now" style={{ left: left(hi) }}><i />Now</span>}
    </>
  ), [...lanes.map((l) => l.list), lanes.length, lo, hi, one, today, marksKey]);

  const down = (e: PointerEvent) => {
    if ((e.target as Element).closest('.band-mark')) return;
    g.current = { on: true, x0: e.clientX, x: e.clientX, ts: e.timeStamp, moved: false, hold: null };
  };
  const move = (e: PointerEvent) => {
    const d = g.current;
    if (!d.on) return;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.x0) < TAP_PX) return;
      d.moved = true;
      setDrag(true);
      try { ref.current!.setPointerCapture(e.pointerId); } catch { /* lost pointer */ }
      if (state.playing) update({ playing: false });
    }
    const dx = e.clientX - d.x;
    const dtm = Math.max(1, e.timeStamp - d.ts);
    d.x = e.clientX;
    d.ts = e.timeStamp;
    if (!dx) return;
    // The finger drags the day: moving it right goes back in time.
    const dir = dx < 0 ? 1 : -1;
    let travel = Math.abs(dx);
    if (d.hold) {
      if (d.hold.dir !== dir) d.hold = null;
      else {
        d.hold.acc += travel;
        if (d.hold.acc < SNAP_HOLD_PX) return;
        travel = d.hold.acc - SNAP_HOLD_PX;
        d.hold = null;
      }
    }
    const cur = viewT();
    let next = cur + (dir * travel) / K;
    if (Math.abs(dx) / dtm >= FAST_DRAG) {
      // Passing a run's start quickly: stop there.
      let s: number | undefined;
      if (dir > 0) s = snaps.find((x) => x > cur && x <= next);
      else for (let i = snaps.length - 1; i >= 0; i--) if (snaps[i] < cur && snaps[i] >= next) { s = snaps[i]; break; }
      if (s !== undefined) { next = s; d.hold = { dir, acc: 0 }; }
    }
    onMove(next);
  };
  const up = (e: PointerEvent) => {
    const d = g.current;
    if (!d.on) return;
    d.on = false;
    setDrag(false);
    if (d.moved) {
      const end = dayRange()[1];
      if (today && viewT() >= end - LIVE_SNAP_MS) setViewTime(end);
      return;
    }
    if ((e.target as Element).closest('.band-mark')) return;
    const r = ref.current!.getBoundingClientRect();
    const t = T + (e.clientX - (r.left + r.width / 2)) / K;
    let lane: string | null = null;
    const ls = ref.current!.querySelectorAll('.band-lane');
    ls.forEach((el, i) => { const b = el.getBoundingClientRect(); if (e.clientY >= b.top - 3 && e.clientY <= b.bottom + 3) lane = lanes[i]?.id ?? null; });
    onTap(t, lane);
  };
  const key = (e: KeyboardEvent) => {
    const step = (e.shiftKey ? 10 : 1) * 60_000;
    if (e.key === 'ArrowLeft') onMove(T - step);
    else if (e.key === 'ArrowRight') onMove(T + step);
    else if (e.key === 'Home') onMove(lo);
    else if (e.key === 'End') onMove(hi);
    else return;
    e.preventDefault();
  };

  return (
    <div class={`band${one ? ' is-one' : ' is-all'}${drag ? ' is-drag' : ''}`} ref={ref} role="slider" tabIndex={0}
      aria-label="Time of day" aria-valuemin={lo} aria-valuemax={hi} aria-valuenow={T} aria-valuetext={fmt.clock(T)}
      style={one ? undefined : ({ '--lanes': lanes.length } as never)}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { g.current.on = false; setDrag(false); }} onKeyDown={key}>
      <div class="band-in" style={{ width: `${((hi - lo) * K).toFixed(0)}px`, transform: `translate3d(${(-(T - lo) * K).toFixed(1)}px,0,0)` }}>
        {inner}
      </div>
      <i class="band-head" aria-hidden="true" />
      {note && <span class="band-note">{note}</span>}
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
      // A short wait right before a lift is its line.
      const q = list[list.indexOf(p) + 1];
      const lift = q && q.kind === 'lift' && q.start <= p.end ? q.seg?.name : null;
      return { title: lift ? `Waiting for ${lift} · ${dur}` : `Waiting · ${dur}`, sub: null, diff: undefined };
    }
    default: return { title: `Break · ${dur}`, sub: null, diff: undefined };
  }
}

/** Nobody out on the slopes at T: "Nobody skiing · 48 min" over the band. */
function everyoneNote(T: number): string | null {
  const p = pieceAt(everyonePieces(), T);
  return p && p.kind === 'break' ? `Nobody skiing · ${fmt.duration(p.end - p.start)}` : null;
}

// ---------------------------------------------------------------- the two views

/** "Follow the action": the camera picks who to show (map/director.ts); remembered on this device. */
function FollowRiders({ on }: { on: boolean }) {
  return (
    <button class={`hl-btn${on ? ' on' : ''}`} aria-pressed={on} onClick={() => setAutoCamera(!on)}>
      Follow the action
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
function OnePerson({ id, lo, hi, T, today }: { id: string; lo: number; hi: number; T: number; today: boolean }) {
  const s = state;
  const r = s.riders.get(id)!;
  const me = s.me?.rider.id;
  const [bandPx, setBandPx] = useState(300);
  const list = piecesOf(id);
  const runs = runsOf(id);
  const half = bandPx / 2 / K;
  const prev = [...runs].reverse().find((p) => p.start < T - 2000) ?? null;
  const next = runs.find((p) => p.start > T + 500) ?? null;
  const cap = captionOf(id, T);
  const marks = dayMarks(lo, hi).filter((m) => m.riderId === id);
  const lanes = useMemo(() => [{ id, color: r.color, list }], [id, r.color, list]);
  const snaps = useMemo(() => runStarts(id), [list]);
  const go = (p: Piece | null) => p && showStretch(id, p);
  const x = (t: number) => clamp((t - lo) / (hi - lo), 0, 1);
  const overview = useMemo(() => (
    <Pieces list={list} left={(t) => `${(x(t) * 100).toFixed(3)}%`} width={(a, b) => `${((x(b) - x(a)) * 100).toFixed(3)}%`} px={() => 0} breakPx={Infinity} />
  ), [list, lo, hi]);
  const tapStrip = (e: MouseEvent) => {
    const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setViewTime(lo + clamp((e.clientX - b.left) / b.width, 0, 1) * (hi - lo), true);
  };
  const tapBand = (t: number) => {
    const p = pieceAt(list, t);
    if (p && p.kind !== 'wait' && p.kind !== 'break') showStretch(id, p);
    else setViewTime(t, true);
  };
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
      <div class="ov" role="button" aria-label={`${r.name}'s whole day`} onClick={tapStrip}>
        {overview}
        <span class="ov-win" style={{ left: `${(x(T - half) * 100).toFixed(2)}%`, width: `${((x(T + half) - x(T - half)) * 100).toFixed(2)}%` }} />
      </div>
      <div class="one-bar">
        <button type="button" class="round tl-step" aria-label="Previous run" disabled={!prev} onClick={() => go(prev)}><IconChevron dir="left" /></button>
        <Band lanes={lanes} lo={lo} hi={hi} T={T} today={today} one marks={marks} snaps={snaps} note={null}
          onMove={(t) => setViewTime(clamp(t, lo, today ? hi - 1000 : hi), true)} onTap={tapBand} onWidth={setBandPx} />
        <button type="button" class="round tl-step" aria-label="Next run" disabled={!next} onClick={() => go(next)}><IconChevron dir="right" /></button>
      </div>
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
  const [bandPx, setBandPx] = useState(300);
  const ids = rows ? stripRiders() : [];
  const lanes = useMemo(() => ids.map((id) => ({ id, color: s.riders.get(id)?.color ?? '#8a929e', list: piecesOf(id) })), [ids.join(), ...ids.map((id) => s.segments.get(id))]);
  const snaps = useMemo(() => runStarts(null), [...ids.map((id) => s.segments.get(id))]);
  const one = !live && rows && s.selected && s.riders.has(s.selected) ? s.selected : null;
  if (one) return <OnePerson id={one} lo={lo} hi={hi} T={T} today={today} />;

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
  const half = bandPx / 2 / K;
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
      {strip && !live && (
        <Band lanes={lanes} lo={lo} hi={hi} T={T} today={today} one={false} marks={[]} snaps={snaps} note={everyoneNote(T)}
          onMove={(t) => scrubTo(clamp(t, lo, today ? hiNow - 1000 : hi))}
          onTap={(t, lane) => {
            const run = lane ? pieceAt(runsOf(lane), t) : null;
            if (lane && run) showStretch(lane, run);
            else scrubTo(t);
          }}
          onWidth={setBandPx} />
      )}
      {strip && !live && (
        <Everyone lo={lo} hi={hi} T={T} marks={dayMarks(lo, hi)} win={[T - half, T + half]} onPick={pickRow} />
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
      <span>{saving ? 'Saving the map for no signal' : `Save map for no signal (${sizeLabel(packageBytes(pkg))})`}</span>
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

