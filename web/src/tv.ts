// TV view: Hesh on a laptop plugged into a TV. Full screen, no controls, the
// screen kept awake, and the day plays by itself: live while anyone rides
// (the camera picks who to show, map/director.ts), an instant replay when
// something worth watching happens, and once the day is over its highlights,
// then "Done for the day", then the highlights again. A tap or a mouse move
// shows Leave TV view for a few seconds.
import type { Moment } from './api';
import { showingLive } from './derive';
import { highlightsReady, pickHighlights, playHighlights, playStretch, watchAgain } from './highlights';
import { goLive } from './live';
import { resetDirector } from './map/director';
import { setWholeDay } from './map/tracks';
import { serverNow, state, subscribe, update } from './store';

/** "Done for the day" stays up this long before the highlights play again. */
const END_MS = 45_000;
/** A moment newer than this when it reaches the TV gets an instant replay. */
const FRESH_MS = 3 * 60_000;
/** Instant replays: how much before the moment, and after it. */
const AIR_BEFORE_MS = 8_000, AIR_AFTER_MS = 3_000;
const RUN_BEFORE_MS = 40_000, AFTER_MS = 3_000;
/** About this long on screen (real ms), whatever the stretch. */
const REPLAY_REAL_MS = 12_000;

let wakeLock: { release(): Promise<void> } | null = null;
let doneAt = 0;
/** Moments already on the TV (or there before it started). */
const seen = new Set<string>();
let timer: number | null = null;

async function keepAwake() {
  try {
    const wl = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (wl && document.visibilityState === 'visible') wakeLock = await wl.request('screen');
  } catch { /* not offered here: the laptop's own settings decide */ }
}

document.addEventListener('visibilitychange', () => {
  if (state.tv && document.visibilityState === 'visible') void keepAwake();
});

/** Full screen needs a tap or click: from the map menu, or the first tap on a TV link. */
export function fullScreen() {
  const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void };
  try {
    if (document.fullscreenElement) return;
    if (el.requestFullscreen) void el.requestFullscreen().catch(() => {});
    else el.webkitRequestFullscreen?.();
  } catch { /* stays in the window */ }
}

export function enterTv() {
  if (state.tv) return;
  for (const m of state.moments) seen.add(m.id);
  resetDirector();
  setWholeDay(false);
  update({ tv: true, panel: null, selected: null, trail: null, following: false, followAuto: false, followIds: [] });
  if (state.date === state.today && state.viewTime !== null && !state.highlights) goLive();
  fullScreen();
  void keepAwake();
  timer ??= window.setInterval(drive, 1000);
  drive();
}

export function leaveTv() {
  if (!state.tv) return;
  if (timer !== null) { clearInterval(timer); timer = null; }
  void wakeLock?.release().catch(() => {});
  wakeLock = null;
  try { if (document.fullscreenElement) void document.exitFullscreen().catch(() => {}); } catch { /* fine */ }
  update({ tv: false, highlights: null, playing: false, following: false, followAuto: false, followIds: [] });
  if (state.date === state.today) goLive();
}

/** The stretch worth an instant replay, at a speed that fits it in about twelve seconds. */
function replayOf(m: Moment) {
  const air = m.kind === 'air';
  const start = Math.max(m.start, m.t - (air ? AIR_BEFORE_MS : RUN_BEFORE_MS));
  const end = m.kind === 'waiting' ? Math.min(m.end, start + RUN_BEFORE_MS) : m.t + (air ? AIR_AFTER_MS : AFTER_MS);
  const rate = Math.max(1, Math.min(20, (end - start) / REPLAY_REAL_MS));
  return { list: [{ start, end, riders: m.rider_ids.filter((id) => state.riders.has(id)), name: m.place, drop: 0 }], rate };
}

/** Worth stopping the live picture for: a card-worthy moment or any air. */
const replayable = (m: Moment) => m.feed || m.kind === 'air';

function drive() {
  if (!state.tv || !state.date || state.dayLoading) return;
  const h = state.highlights;
  if (h && !h.done) return;
  if (h?.done) {
    // An instant replay ends back on the live picture; the day's highlights rest on "Done for the day", then play again.
    if (h.moment) { update({ highlights: null, playing: false }); if (state.date === state.today) goLive(); return; }
    doneAt ||= performance.now();
    if (performance.now() - doneAt > END_MS) { doneAt = 0; watchAgain(); }
    return;
  }
  doneAt = 0;
  if (state.playing) return;
  if (!showingLive()) {
    // An earlier day: its highlights, over and over.
    if (state.date !== state.today && pickHighlights().length) playHighlights();
    return;
  }
  // Something just happened: show it again.
  const now = serverNow();
  for (const m of state.moments) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    if (!replayable(m) || now - m.t > FRESH_MS) continue;
    const r = replayOf(m);
    if (r.list[0].riders.length) { playStretch(r.list, { rate: r.rate, moment: m }); return; }
  }
  // The day is over: wrap up with its highlights instead of following anyone home.
  if (highlightsReady()) playHighlights();
}

subscribe(() => {
  if (state.tv) drive();
});

// Opening a link with ?tv goes straight into it once the day is on screen.
if (new URLSearchParams(location.search).has('tv')) {
  const off = subscribe(() => {
    if (state.tv || !state.pkg || !state.date || state.dayLoading) return;
    off();
    enterTv();
  });
}
