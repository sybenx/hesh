// TV view: Hesh on a laptop plugged into a TV. Full screen, no controls, the
// screen kept awake, and it plays by itself for hours. Two ways, picked when
// it starts (Play on a TV):
// - Live and highlights: while anyone is out (riding a lift counts: they're
//   on the mountain), live, with where everyone is down the side and an
//   instant replay when something worth it happens. When nobody has been out
//   for a couple of minutes, the show (reel.ts) carries on from its next
//   beat; when someone sets off, the beat on screen finishes (10 s at most)
//   and it cuts to live.
// - Highlights only: the show, the trip so far, over and over.
// The show never ends: it loops. Highlights never start on the phone's map
// by themselves; only the Highlights button and the TV play them.
// A tap or a mouse move shows Leave TV view for a few seconds.
import { goLive, showDay } from './live';
import { resetDirector } from './map/director';
import { setWholeDay } from './map/tracks';
import { endBeatSoon, freshToday, itemFromMoment, replayNow, seenSoFar, showRunning, startShow, stopShow } from './reel';
import { ridingNowCount } from './replay';
import { serverNow, state, subscribe, update } from './store';

/** When someone sets off, the beat on screen gets at most this long to finish. */
const FINISH_BEAT_MS = 10_000;
/** Nobody out for this long: the show picks up again. */
const QUIET_MS = 2 * 60_000;
/** A big air newer than this when it comes in gets an instant replay. */
const FRESH_MS = 3 * 60_000;
/** How often to look for news to replay while live. */
const NEWS_EVERY_MS = 30_000;

let wakeLock: { release(): Promise<void> } | null = null;
let timer: number | null = null;
/** What the TV is doing: the show, live, or an instant replay. */
let phase: 'show' | 'live' | 'replay' = 'show';
/** When the last rider stopped (performance.now), while live. */
let quietSince: number | null = null;
let newsAt = 0;
/** Moments already on the TV (or there before it started). */
const seen = new Set<string>();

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

/** Live only makes sense while the trip is on: today is one of its days. */
export function tripIsOn(): boolean {
  const t = state.trip;
  return !!t && !!state.today && state.today >= t.start_date && state.today <= t.end_date;
}

const someoneOut = () => ridingNowCount() > 0;
const liveMode = () => state.tvMode === 'live' && tripIsOn();

export function enterTv(mode: 'live' | 'highlights' = state.tvMode) {
  if (state.tv) return;
  for (const m of state.moments) seen.add(m.id);
  void seenSoFar();
  resetDirector();
  setWholeDay(false);
  update({ tv: true, tvMode: mode, panel: null, selected: null, trail: null, following: false, followAuto: false, followIds: [], highlights: null, playing: false });
  fullScreen();
  void keepAwake();
  quietSince = null;
  if (liveMode() && someoneOut()) toLive();
  else { phase = 'show'; startShow(); }
  timer ??= window.setInterval(drive, 1000);
}

export function leaveTv() {
  if (!state.tv) return;
  if (timer !== null) { clearInterval(timer); timer = null; }
  stopShow();
  void wakeLock?.release().catch(() => {});
  wakeLock = null;
  try { if (document.fullscreenElement) void document.exitFullscreen().catch(() => {}); } catch { /* fine */ }
  update({ tv: false, highlights: null, playing: false, following: false, followAuto: false, followIds: [] });
  goLive();
}

/** Today, now: the live picture. */
function toLive() {
  phase = 'live';
  quietSince = null;
  newsAt = performance.now();
  stopShow();
  if (state.today && state.date !== state.today) void showDay(state.today);
  else goLive();
}

function backToLive() {
  if (!state.tv) return;
  phase = 'live';
  if (state.date !== state.today && state.today) void showDay(state.today);
  else goLive();
}

async function lookForNews() {
  newsAt = performance.now();
  // A big air off the live stream comes in first.
  const now = serverNow();
  for (const m of state.moments) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    if (m.kind !== 'air' || now - m.t > FRESH_MS) continue;
    const item = itemFromMoment(m);
    if (item && !(state.trip?.tv_hidden ?? []).includes(item.key)) { replay(item); return; }
  }
  // Then whatever else today's riding now has (a first, a longest run yet...).
  const fresh = await freshToday();
  if (fresh.length && phase === 'live' && state.tv) replay(fresh[0]);
}

function replay(item: Parameters<typeof replayNow>[0]) {
  phase = 'replay';
  replayNow(item, backToLive);
}

function drive() {
  if (!state.tv || !state.date || state.dayLoading) return;
  if (!liveMode()) {
    // Highlights only (or the trip is over): the show, always.
    if (phase !== 'show' || !showRunning()) { phase = 'show'; startShow(); }
    return;
  }
  const out = someoneOut();
  if (phase === 'show') {
    // Someone set off: finish this beat, then live.
    if (out) endBeatSoon(FINISH_BEAT_MS, toLive);
    else if (!showRunning()) startShow();
    return;
  }
  if (phase === 'replay') return;
  // Live.
  if (out) {
    quietSince = null;
    if (state.date !== state.today || state.viewTime !== null) { backToLive(); return; }
    if (performance.now() - newsAt > NEWS_EVERY_MS || state.moments.some((m) => !seen.has(m.id))) void lookForNews();
    return;
  }
  quietSince ??= performance.now();
  if (performance.now() - quietSince > QUIET_MS) {
    phase = 'show';
    startShow();
  }
}

subscribe(() => {
  if (!state.tv && (showRunning() || state.reel)) stopShow();
});

// Opening a link with ?tv goes straight into it once the day is on screen (?tv=highlights: highlights only).
const tvParam = new URLSearchParams(location.search).get('tv');
if (tvParam !== null) {
  const off = subscribe(() => {
    if (state.tv || !state.pkg || !state.date || state.dayLoading) return;
    off();
    enterTv(tvParam === 'highlights' ? 'highlights' : 'live');
  });
}
