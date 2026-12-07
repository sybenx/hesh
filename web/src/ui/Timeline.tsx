// The day's timeline: play and pause, the clock, Follow riders (the camera
// picks who to show), LIVE or Back to live, and the slider with chat and photo marks. The slider only moves when
// dragged or playing; the right-hand end of today is live.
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
import { Everyone, stripRiders } from './Everyone';
import { fmt } from './format';
import { IconDownload, IconPause, IconPlay } from './icons';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

/** Today or a trip day someone can go live from. */
function canGoLive() {
  return (!!state.today && state.days.includes(state.today)) || state.trips.some((t) => t.status === 'current');
}

/** Move the map's time; at the right-hand end of today, back to live. */
export function setViewTime(t: number) {
  const [lo, hi] = dayRange();
  const today = state.date === state.today;
  if (today && t >= hi - (hi - lo) * 0.004) update({ viewTime: null, playing: false, following: false });
  else update({ viewTime: Math.round(clamp(t, lo, hi)), following: false });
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

function Slider({ lo, hi, live }: { lo: number; hi: number; live: boolean }) {
  const s = state;
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState(false);
  const T = live ? hi : clamp(viewT(), lo, hi);
  const frac = hi > lo ? (T - lo) / (hi - lo) : 1;

  const fromX = (x: number) => {
    const r = ref.current!.getBoundingClientRect();
    setViewTime(lo + clamp((x - r.left) / r.width, 0, 1) * (hi - lo));
  };
  const onKey = (e: KeyboardEvent) => {
    const step = (e.shiftKey ? 10 : 1) * 60_000;
    if (e.key === 'ArrowLeft') setViewTime(T - step);
    else if (e.key === 'ArrowRight') setViewTime(T + step);
    else if (e.key === 'Home') setViewTime(lo);
    else if (e.key === 'End') setViewTime(hi);
    else return;
    e.preventDefault();
  };

  const marks: { left: number; kind: 'msg' | 'media'; color: string; key: string }[] = [];
  for (const m of s.messages.values()) {
    if (m.t < lo || m.t > hi) continue;
    marks.push({ left: (m.t - lo) / (hi - lo), kind: 'msg', color: s.riders.get(m.rider_id)?.color ?? '#687080', key: 'm' + m.id });
  }
  for (const m of s.media.values()) {
    if (m.taken_at < lo || m.taken_at > hi) continue;
    marks.push({ left: (m.taken_at - lo) / (hi - lo), kind: 'media', color: s.riders.get(m.rider_id)?.color ?? '#687080', key: 'p' + m.id });
  }

  return (
    <div
      class={`slider${drag ? ' is-drag' : ''}${live ? ' is-live' : ''}`}
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label="Drag to replay the day"
      aria-valuemin={lo}
      aria-valuemax={hi}
      aria-valuenow={T}
      aria-valuetext={live ? 'Now' : fmt.clock(T)}
      onKeyDown={onKey}
      onPointerDown={(e) => { try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* synthetic or lost pointer */ } setDrag(true); update({ playing: false }); fromX(e.clientX); }}
      onPointerMove={(e) => { if (drag) fromX(e.clientX); }}
      onPointerUp={() => setDrag(false)}
      onPointerCancel={() => setDrag(false)}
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
        {!live && <span class="slider-bubble">{fmt.clock(T)}</span>}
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
  const followBtn = showFollowRiders(s.autoCamera) && !!s.pkg && !(s.highlights && !s.highlights.done);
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
      <Slider lo={lo} hi={hi} live={live} />
      {strip
        ? <Everyone lo={lo} hi={hi} T={live ? null : T} marks={momentMarks()} />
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
