// TV view: Hesh on a laptop plugged into a TV. Full screen, no controls, the
// screen kept awake (awake.ts). Two ways, picked when it starts (Play on a TV):
// - Lazy mode, on all day for a glance: while anyone is out (riding a lift
//   counts: they're on the mountain), live, with where everyone is down the
//   side and an instant replay when something worth it happens. When nobody
//   has been out for a couple of minutes (or the trip isn't on), the day's
//   moments, photos and messages play, a few at a time, over and over
//   (reel.ts); when someone sets off, the beat on screen finishes (10 s at
//   most) and it cuts to live. It never ends.
// - Highlights, to sit down and watch: one day (today, or any earlier one)
//   or the whole trip, start to finish, once. Nothing cuts in. Then it goes
//   on in lazy mode by itself.
// Highlights never start on the phone's map by themselves; only the
// Highlights button and the TV play them.
// A tap or a mouse move shows Leave TV view for a few seconds.
import { goLive, showDay } from './live';
import { resetDirector } from './map/director';
import { setWholeDay } from './map/tracks';
import { endBeatSoon, freshToday, highlightsOn, itemFromMoment, replayNow, seenSoFar, showRunning, startShow, stopShow } from './reel';
import type { ShowKind } from './reelPlan';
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

let timer: number | null = null;
/** What the TV is doing: the show, live, or an instant replay. */
let phase: 'show' | 'live' | 'replay' = 'show';
/** When the last rider stopped (performance.now), while live. */
let quietSince: number | null = null;
let newsAt = 0;
/** Moments already on the TV (or there before it started). */
const seen = new Set<string>();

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
/** Live only in lazy mode, while the trip is on. */
const liveMode = () => state.tvMode === 'lazy' && tripIsOn();
/** The all-day show: today's moments (the newest day's when today has none). */
const lazyShow = (): ShowKind => ({ kind: 'lazy', date: state.today ?? '' });

/** The TV: lazy mode, or highlights of one day or the whole trip (then lazy mode). */
export function enterTv(mode: 'lazy' | 'highlights' = 'lazy', show: ShowKind = { kind: 'day', date: state.today ?? '' }) {
  if (state.tv) return;
  for (const m of state.moments) seen.add(m.id);
  void seenSoFar();
  resetDirector();
  setWholeDay(false);
  update({ tv: true, tvMode: mode, tvShow: show, panel: null, selected: null, trail: null, following: false, followAuto: false, followIds: [], highlights: null, playing: false });
  fullScreen();
  quietSince = null;
  if (mode === 'highlights') toHighlights();
  else if (liveMode() && someoneOut()) toLive();
  else toShow();
  timer ??= window.setInterval(drive, 1000);
}

function toHighlights() {
  phase = 'show';
  startShow(state.tvShow, toLazy);
}

/** Highlights are over: lazy mode from here. */
function toLazy() {
  if (!state.tv) return;
  update({ tvMode: 'lazy' });
  quietSince = null;
  if (liveMode() && someoneOut()) toLive();
  else toShow();
}

function toShow() {
  phase = 'show';
  startShow(lazyShow());
}

export function leaveTv() {
  if (!state.tv) return;
  if (timer !== null) { clearInterval(timer); timer = null; }
  stopShow();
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
  if (state.tvMode === 'highlights') {
    // Highlights play through; nothing cuts in. They hand over to lazy mode at the end.
    if (!highlightsOn()) toHighlights();
    return;
  }
  if (!liveMode()) {
    // The trip isn't on: the day's moments, always.
    if (phase !== 'show' || !showRunning()) toShow();
    return;
  }
  const out = someoneOut();
  if (phase === 'show') {
    // Someone set off: finish this beat, then live.
    if (out) endBeatSoon(FINISH_BEAT_MS, toLive);
    else if (!showRunning()) toShow();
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
  if (performance.now() - quietSince > QUIET_MS) toShow();
}

subscribe(() => {
  if (!state.tv && (showRunning() || state.reel)) stopShow();
});

// Opening a link with ?tv goes straight into lazy mode once the day is on screen.
// ?tv=highlights: today's highlights (&day=2026-12-08 for another day); ?tv=trip: the whole trip's.
const params = new URLSearchParams(location.search);
const tvParam = params.get('tv');
if (tvParam !== null) {
  const off = subscribe(() => {
    if (state.tv || !state.pkg || !state.date || state.dayLoading) return;
    off();
    if (tvParam === 'trip') enterTv('highlights', { kind: 'trip' });
    else if (tvParam === 'highlights') enterTv('highlights', { kind: 'day', date: params.get('day') ?? state.today ?? state.days[state.days.length - 1] ?? '' });
    else enterTv('lazy');
  });
}
