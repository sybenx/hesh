// The day's timeline: play and pause, the clock, Follow riders (the camera
// picks who to show), LIVE or Back to live, and the slider with chat and photo marks. The slider only moves when
// dragged or playing; the right-hand end of today is live. Looking back, the
// slider covers one stretch (the followed rider's run, else twenty minutes),
// so a finger's width is seconds; the arrows and the row of everyone's runs
// make the big moves.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Segment } from '../api';
import { follow, setAutoCamera } from '../map/follow';
import { finishHighlights, highlightStep, highlightsReady, playHighlights } from '../highlights';
import { goLive } from '../live';
import { cachePackage, packageBytes, pkgKey, sizeLabel } from '../offline';
import { dayRange, playFrom, playStep, ridingNowCount } from '../replay';
import { isLive, serverNow, state, update, viewT } from '../store';
import { dayName } from '../time';
import { useStore } from './common';
import { showFollowRiders } from './Controls';
import { momentMarks } from './MomentCard';
import { closeRider } from './RiderSheet';
import { Everyone, stripRiders } from './Everyone';
import { fmt } from './format';
import { IconChevron, IconDownload, IconPause, IconPlay } from './icons';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

/** Today or a trip day someone can go live from. */
function canGoLive() {
  return (!!state.today && state.days.includes(state.today)) || state.trips.some((t) => t.status === 'current');
}

/** Move the map's time; at the right-hand end of today, back to live.
 *  `keepFollow`: the camera stays on the one rider it was asked to follow,
 *  or moves to the rider whose card is open and stays on them. */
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

/** Who the slider follows while looking back: the rider whose card is open,
 *  or the one rider the camera was asked to follow (not Follow riders picking). */
export function focusRider(): string | null {
  if (state.selected) return state.selected;
  return !state.followAuto && state.followIds.length === 1 ? state.followIds[0] : null;
}

/** With nobody to follow, the slider covers this much of the day at a time. */
const WINDOW_MS = 20 * 60_000;
/** Pushing on past an end of the slider this far (px) moves to the next or previous stretch. */
const PUSH_PX = 36;

interface Win { a: number; b: number; who: string | null; seg: Segment | null }

/** The stretch the slider covers while looking back: the followed rider's
 *  run, lift ride or stop at the time shown (else their next one), or twenty
 *  minutes of everyone. */
export function barWindow(T: number, lo: number, hi: number): Win {
  const who = focusRider();
  if (who) {
    const segs = (state.segments.get(who) ?? []).filter((g) => g.end > g.start).sort((x, y) => x.start - y.start);
    const g = segs.find((x) => x.start <= T && T < x.end) ?? segs.find((x) => x.start > T) ?? segs[segs.length - 1];
    if (g) {
      const a = Math.max(lo, g.start), b = Math.min(hi, g.end);
      if (b > a) return { a, b, who, seg: g };
    }
  }
  let a = Math.floor(T / WINDOW_MS) * WINDOW_MS;
  if (a >= hi) a = hi - WINDOW_MS;
  a = Math.max(lo, a);
  return { a, b: Math.min(hi, a + WINDOW_MS), who: null, seg: null };
}

function runsOf(id: string): Segment[] {
  return (state.segments.get(id) ?? []).filter((g) => g.type === 'run').sort((x, y) => x.start - y.start);
}

/** Where the arrows go: the followed rider's next or previous run, else twenty minutes on or back. */
function stepTarget(dir: 1 | -1, win: Win, lo: number, hi: number): number | null {
  if (win.who) {
    const runs = runsOf(win.who);
    const g = dir > 0 ? runs.find((x) => x.start >= win.b) : [...runs].reverse().find((x) => x.end <= win.a);
    return g ? g.start : null;
  }
  if (dir > 0) return win.b < hi || state.date === state.today ? win.b : null;
  return win.a > lo ? Math.max(lo, win.a - WINDOW_MS) : null;
}

/** What the slider covers, under it: the run or lift (who is on the map's
 *  follow chip; when, on the clock above and the band on the rows). */
function winWhat(win: Win) {
  const g = win.seg;
  if (!win.who || !g) return null;
  return g.type === 'run' ? g.name ?? 'Run' : g.type === 'lift' ? g.name ?? 'Lift' : g.type === 'idle' ? 'Stopped' : 'Walking';
}

/** Play the replay forward until the end of the day (or live). */
/** Replay speed on a run: a ten-minute run plays in half a minute. */
const RUN_RATE = 20;

/** Play or pause the replay. Playing shows runs only (a tapped rider's, else
 *  everyone's), one after the other; lifts and standing around are skipped. */
export function togglePlay() {
  if (state.playing) { update({ playing: false }); return; }
  const [, hi] = dayRange();
  // After a run picked on the everyone strip, Play goes back to everyone's runs.
  if (runFollow && !state.followAuto && state.followIds.length === 1 && state.followIds[0] === runFollow) {
    update({ following: false, followIds: [] });
  }
  runFollow = null;
  update({ playing: true, viewTime: playFrom(state.viewTime ?? hi, state.selected) });
}

/** Playing one run picked on the everyone strip: pause at its end. */
let stopAt: number | null = null;
/** Who that run was: the camera follows them until Play is pressed again. */
let runFollow: string | null = null;

/** Play one rider's run, following them, and pause at its end. */
export function playRun(riderId: string, seg: Segment) {
  stopAt = seg.end;
  runFollow = riderId;
  update({ viewTime: seg.start, playing: true, selected: null, panel: null, trail: null });
  follow([riderId]);
}

/** The replay clock. Mounted once by App, so opening a rider's card doesn't stop it. */
export function usePlayer() {
  const s = useStore();
  useEffect(() => {
    if (!s.playing) { stopAt = null; return; }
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
      const next = playStep(T, dt * RUN_RATE, state.selected);
      if (stopAt !== null && (next === null || next >= stopAt)) {
        // The picked run is over: rest at its end.
        update({ viewTime: Math.min(stopAt, hi), playing: false });
        stopAt = null;
        return;
      }
      if (next === null || next >= hi) {
        // Past the last run: today goes back to live, another day rests there.
        if (state.date === state.today) update({ viewTime: null, playing: false });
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

function Slider({ lo, hi, live, win = null }: { lo: number; hi: number; live: boolean; win?: Win | null }) {
  const s = state;
  const ref = useRef<HTMLDivElement>(null);
  // What a drag moves through, fixed when it starts: one begun live covers the whole day.
  const [drag, setDrag] = useState<null | 'day' | 'win'>(null);
  const grab = useRef({ on: false, win: false, x: 0, push: 0 });
  const span = drag !== 'day' ? win : null;
  const a = span ? span.a : lo, b = span ? span.b : hi;
  const T = live ? hi : clamp(viewT(), a, b);
  const frac = b > a ? (T - a) / (b - a) : 1;

  const fromX = (x: number) => {
    const r = ref.current!.getBoundingClientRect();
    setViewTime(lo + clamp((x - r.left) / r.width, 0, 1) * (hi - lo));
  };
  /** Within the stretch the finger moves by how far it slid, not where it is,
   *  so pushing on past an end can turn the page to the next stretch. */
  const slide = (x: number) => {
    const g = grab.current;
    const r = ref.current!.getBoundingClientRect();
    const w = barWindow(viewT(), lo, hi);
    const dx = x - g.x;
    g.x = x;
    const t = viewT() + (dx * (w.b - w.a)) / r.width;
    if (t < w.b && t >= w.a) { g.push = 0; setViewTime(t, true); return; }
    g.push += dx;
    if (g.push > PUSH_PX) { g.push = 0; setViewTime(w.b, true); }
    else if (g.push < -PUSH_PX) { g.push = 0; setViewTime(w.a - 1000, true); }
    else setViewTime(clamp(t, w.a, w.b - 1000), true);
  };
  const onDown = (e: PointerEvent) => {
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* synthetic or lost pointer */ }
    update({ playing: false });
    grab.current = { on: true, win: !!win, x: e.clientX, push: 0 };
    setDrag(win ? 'win' : 'day');
    if (!win) { fromX(e.clientX); return; }
    const r = ref.current!.getBoundingClientRect();
    setViewTime(win.a + clamp((e.clientX - r.left) / r.width, 0, 0.999) * (win.b - win.a), true);
  };
  const onMove = (e: PointerEvent) => {
    const g = grab.current;
    if (!g.on) return;
    if (g.win) slide(e.clientX);
    else fromX(e.clientX);
  };
  const onUp = () => { grab.current.on = false; setDrag(null); };
  const onKey = (e: KeyboardEvent) => {
    const step = span ? (e.shiftKey ? 30_000 : 5_000) : (e.shiftKey ? 10 : 1) * 60_000;
    const keep = !!span;
    if (e.key === 'ArrowLeft') setViewTime(T - step, keep);
    else if (e.key === 'ArrowRight') setViewTime(T + step, keep);
    else if (e.key === 'Home') setViewTime(a, keep);
    else if (e.key === 'End') setViewTime(span ? b - 1000 : hi, keep);
    else return;
    e.preventDefault();
  };

  const marks: { left: number; kind: 'msg' | 'media'; color: string; key: string }[] = [];
  for (const m of s.messages.values()) {
    if (m.t < a || m.t > b) continue;
    marks.push({ left: (m.t - a) / (b - a), kind: 'msg', color: s.riders.get(m.rider_id)?.color ?? '#687080', key: 'm' + m.id });
  }
  for (const m of s.media.values()) {
    if (m.taken_at < a || m.taken_at > b) continue;
    marks.push({ left: (m.taken_at - a) / (b - a), kind: 'media', color: s.riders.get(m.rider_id)?.color ?? '#687080', key: 'p' + m.id });
  }

  return (
    <div
      class={`slider${drag ? ' is-drag' : ''}${live ? ' is-live' : ''}`}
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label="Drag to replay the day"
      aria-valuemin={a}
      aria-valuemax={b}
      aria-valuenow={T}
      aria-valuetext={live ? 'Now' : span ? fmt.clockSec(T) : fmt.clock(T)}
      onKeyDown={onKey}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      <div class="slider-marks" aria-hidden="true">
        {marks.map((m) => (
          <svg key={m.key} class={`mark mark-${m.kind}`} viewBox="-2 -2 16 16" style={{ left: `${m.left * 100}%`, '--c': m.color } as never}>
            <circle cx="6" cy="6" r="7.6" fill="#fff" />
            {m.kind === 'msg'
              ? <path d="M2 2.5h8a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5.5L3 10.5V8.5H2a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Z" />
              : <path d="M1.5 4a1 1 0 0 1 1-1h1.6l.9-1.3h2l.9 1.3h1.6a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1Zm4.5 4.6a1.9 1.9 0 1 0 0-3.8 1.9 1.9 0 0 0 0 3.8Z" fill-rule="evenodd" />}
          </svg>
        ))}
      </div>
      <div class="slider-track"><div class="slider-fill" style={{ width: `${frac * 100}%` }} /></div>
      <div class="slider-thumb" style={{ left: `${frac * 100}%` }}>
        {!live && <span class="slider-bubble">{span ? fmt.clockSec(T) : fmt.clock(T)}</span>}
      </div>
    </div>
  );
}

/** The timeline part of the bottom card. With `rows`, everyone's runs under
 *  the slider, which then lines up with them. */
/** The camera picks who to show (map/director.ts); remembered on this device. */
function FollowRiders({ on }: { on: boolean }) {
  return (
    <button class={`hl-btn${on ? ' on' : ''}`} aria-pressed={on} onClick={() => setAutoCamera(!on)}>
      Follow riders
    </button>
  );
}

/** A face on everyone's rows: that rider's card, folded over the timeline, and
 *  the map on them (they may be off screen); again, closed. */
function pickRider(id: string) {
  if (state.selected === id) { closeRider(); return; }
  update({ selected: id, panel: null, trail: null, playing: false });
  follow([id]);
}

export function Timeline({ rows = false }: { rows?: boolean }) {
  const s = useStore();
  const [lo, hi] = dayRange();
  const today = s.date === s.today;
  const live = isLive() && today;
  const T = live ? hi : viewT();
  // With no signal the live end is the last word anyone sent.
  const quiet = live && (!s.online || s.stream === 'retrying');
  let lastT = 0;
  if (quiet) for (const ls of s.lastSeen.values()) lastT = Math.max(lastT, ls.t);
  const clock = quiet && lastT ? fmt.clock(lastT) : fmt.clock(live ? serverNow() : T);
  // Live needs no day name: LIVE says it.
  const label = s.dayLoading ? 'Loading the day' : quiet && lastT ? 'Last update' : live ? '' : today ? 'Earlier today' : s.date ? dayName(s.date, s.today, 'long') : '';
  const strip = rows && stripRiders().length > 0;
  // The day is over: its highlights a tap away (in place of LIVE, which says little by then).
  const hl = highlightsReady();
  // One rider followed by choice (the chip at the top names them, its X ends it)
  // or picked: Follow riders waits till then, so the two never sit side by side.
  const chosen = (s.following && !s.followAuto && s.followIds.length > 0) || (!live && !!s.selected);
  const followBtn = showFollowRiders(s.autoCamera) && !!s.pkg && !(s.highlights && !s.highlights.done) && !chosen;
  const win = !live && strip ? barWindow(T, lo, hi) : null;
  const back = win ? stepTarget(-1, win, lo, hi) : null;
  const on = win ? stepTarget(1, win, lo, hi) : null;
  const go = (t: number | null) => { if (t === null) return; update({ playing: false }); setViewTime(t, true); };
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
          <button class="hl-btn" onClick={playHighlights}>Highlights</button>
        ) : live ? (
          quiet ? null : <span class="live-word" aria-label="Showing live"><i />LIVE</span>
        ) : canGoLive() ? (
          <button class="live-btn is-lit" onClick={() => { update({ playing: false }); goLive(); }}><i />Back to live</button>
        ) : null}
      </div>
      {/* Looking back there's no room beside the clock: the chips get a row of their own. */}
      {!live && ((!s.playing && hl) || followBtn) && (
        <div class="tl-chips">
          {!s.playing && hl && <button class="hl-btn" onClick={playHighlights}>Highlights</button>}
          {followBtn && <FollowRiders on={s.autoCamera} />}
        </div>
      )}
      {/* The slider keeps its place among these, so a drag begun live carries on when the card turns. */}
      <div class="tl-bar">
        {win && <button class="round tl-step" aria-label={win.who ? 'Previous run' : '20 minutes earlier'} disabled={back === null} onClick={() => go(back)}><IconChevron dir="left" /></button>}
        <Slider lo={lo} hi={hi} live={live} win={win} />
        {win && <button class="round tl-step" aria-label={win.who ? 'Next run' : '20 minutes later'} disabled={on === null} onClick={() => go(on)}><IconChevron dir="right" /></button>}
      </div>
      {win?.who && <div class="tl-win-what">{winWhat(win)}</div>}
      {strip
        ? <Everyone lo={lo} hi={hi} T={live ? null : T} marks={momentMarks()} win={win ? [win.a, win.b] : null}
          focus={win?.who ?? null} onPick={pickRider}
          onScrub={(t) => { update({ playing: false }); setViewTime(t, true); }} />
        : <div class="tl-ends"><span>{fmt.clock(lo)}</span><span>{today ? 'Now' : fmt.clock(hi)}</span></div>}
    </div>
  );
}

/**
 * The timeline folded into one row, under Start skiing and the stopped cards:
 * Replay and the day's slider with its chat and photo marks.
 * Touching either goes back in time, and the bottom card opens the full
 * timeline; LIVE brings the card back.
 */
export function TimelineMini() {
  const s = useStore();
  const [lo, hi] = dayRange();
  if (s.phase !== 'ready' || !s.date || !(hi > lo)) return null;
  return (
    <div class="tl-mini">
      <button class="round small" aria-label="Replay the day" onClick={togglePlay}><IconPlay /></button>
      <div class="tl-mini-track" aria-label="Today so far">
        <Slider lo={lo} hi={hi} live />
      </div>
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
        <button class="btn" onClick={() => update({ panel: 'summary' })}>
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
