// The day's timeline: back 15 minutes, play or pause the replay, the clock,
// LIVE, and the slider with chat and photo marks. The slider only moves when
// dragged or playing; the right-hand end of today is live.
import { useEffect, useRef, useState } from 'preact/hooks';
import { finishHighlights, highlightStep } from '../highlights';
import { goLive } from '../live';
import { cachePackage, packageBytes, pkgKey, sizeLabel } from '../offline';
import { dayRange, playFrom, playStep, ridingNowCount } from '../replay';
import { isLive, serverNow, state, update, viewT } from '../store';
import { dayName } from '../time';
import { useStore } from './common';
import { fmt } from './format';
import { IconDownload, IconPause, IconPlay, IconRewind } from './icons';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const STEP_MS = 15 * 60_000;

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

/** Back 15 minutes (from live too). */
export function rewind() {
  const [lo, hi] = dayRange();
  const T = isLive() && state.date === state.today ? hi : viewT();
  update({ viewTime: Math.max(lo, Math.round(T - STEP_MS)), following: false, followIds: [] });
}

/** Play the replay forward until the end of the day (or live). */
/** Replay speed on a run: a ten-minute run plays in half a minute. */
const RUN_RATE = 20;

/** Play or pause the replay. Playing shows runs only (a tapped rider's, else
 *  everyone's), one after the other; lifts and standing around are skipped. */
export function togglePlay() {
  if (state.playing) { update({ playing: false }); return; }
  const [, hi] = dayRange();
  update({ playing: true, viewTime: playFrom(state.viewTime ?? hi, state.selected) });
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
        const step = highlightStep(T, dt * RUN_RATE);
        if (step === null) { finishHighlights(); return; }
        update({ viewTime: Math.round(step) });
        raf = requestAnimationFrame(tick);
        return;
      }
      const next = playStep(T, dt * RUN_RATE, state.selected);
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
        {marks.map((m) => <i key={m.key} class={`mark mark-${m.kind}`} style={{ left: `${m.left * 100}%`, '--c': m.color } as never} />)}
      </div>
      <div class="slider-track"><div class="slider-fill" style={{ width: `${frac * 100}%` }} /></div>
      <div class="slider-thumb" style={{ left: `${frac * 100}%` }}>
        {!live && <span class="slider-bubble">{fmt.clock(T)}</span>}
      </div>
    </div>
  );
}

/** The timeline part of the bottom card. */
export function Timeline() {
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
  const label = s.dayLoading ? 'Loading the day' : quiet && lastT ? 'Last update' : s.date ? dayName(s.date, s.today, 'long') : '';
  return (
    <div class="tl">
      <div class="tl-head">
        <div class="tl-left">
          {live ? (
            <button class="round dark" aria-label="Rewind 15 minutes" onClick={rewind}><IconRewind /></button>
          ) : (
            <>
              <button class="round" aria-label="Back 15 minutes" onClick={rewind}><IconRewind /></button>
              <button class="round dark" aria-label={s.playing ? 'Pause the replay' : 'Play the replay'} aria-pressed={s.playing}
                onClick={togglePlay}>
                {s.playing ? <IconPause /> : <IconPlay />}
              </button>
            </>
          )}
          <div class="tl-time"><b>{clock}</b><small>{label}</small></div>
        </div>
        {live ? (
          <span class="live-word" aria-label="Showing live"><i />LIVE</span>
        ) : canGoLive() ? (
          <button class="live-btn is-lit" onClick={() => { update({ playing: false }); goLive(); }} aria-label="Back to live"><i />LIVE</button>
        ) : null}
      </div>
      <Slider lo={lo} hi={hi} live={live} />
      <div class="tl-ends"><span>{fmt.clock(lo)}</span><span>{today ? 'Now' : fmt.clock(hi)}</span></div>
    </div>
  );
}

/**
 * The timeline folded into one row, under Start skiing and the stopped cards:
 * back 15 minutes and the day's slider with its chat and photo marks.
 * Touching either goes back in time, and the bottom card opens the full
 * timeline; LIVE brings the card back.
 */
export function TimelineMini() {
  const s = useStore();
  const [lo, hi] = dayRange();
  if (s.phase !== 'ready' || !s.date || !(hi > lo)) return null;
  return (
    <div class="tl-mini">
      <button class="round small" aria-label="Rewind 15 minutes" onClick={rewind}><IconRewind /></button>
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
      <IconDownload size={16} />
      <span>{saving ? 'Saving map' : `Save map for no signal (${sizeLabel(packageBytes(pkg))})`}</span>
    </button>
  );
}

/** While looking back: how many are out riding right now. */
export function RidingNow() {
  const s = useStore();
  const live = isLive() && s.date === s.today;
  if (live || s.phase !== 'ready' || !canGoLive()) return null;
  const n = ridingNowCount();
  // Over the highlights only when someone is out riding again.
  if (s.highlights && n === 0) return null;
  return (
    <button class="banner glass riding-now" onClick={() => { update({ playing: false }); goLive(); }}>
      <i class={n ? 'on' : ''} />
      <span>{n === 0 ? 'Nobody riding right now' : `${n} riding now`}</span>
      <b>Jump to now</b>
    </button>
  );
}
