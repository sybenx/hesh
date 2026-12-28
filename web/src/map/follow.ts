// The camera following one rider or a group (a merged bubble tapped on the
// map, a rider card's Follow, Follow me, or on its own).
//
// With Keep skiers in view on, watching live or playing the replay, the map
// keeps everyone who is skiing in view together, drifting as they spread out
// or bunch up. On the TV the director (map/director.ts) picks who to show
// instead, one group at a time. A tapped rider is shown while their
// card is open. Dragging the map or a picked run hands the camera to the
// viewer until they let go. Playing the day's highlights, it follows whoever
// is on the one playing.
//
// The zoom goes with speed: close in when they are slow or standing, wider
// when they are flying, with room ahead of them in the way they are going.
//
// Looking back (playing or dragging the timeline, not the highlights or
// Follow the action), the camera holds still instead: it frames the whole
// stretch the timeline's lower slider is on (a run, a lift ride, a walk) once,
// and the dot moves across the map; the next stretch gets framed in turn.
import maplibregl from 'maplibre-gl';
import { piecesOf, stretchAt, stretchesOf } from '../dayline';
import { showingLive } from '../derive';
import { idxAt, riderNow } from '../replay';
import { isLive, state, update, viewT } from '../store';
import { pickShot, resetDirector } from './director';
import { onRoad, showOnRoad } from './roads';
import { atResort, fitResort, fitRotated, focusOn, follow as mapFollow, frameRotated, handOnMap, lookUphillFrom, map, uiPadding, viewerMoved, viewerTouchedAt } from './map';

/** Follow these riders: the map keeps them in view as they move. */
export function follow(ids: string[]) {
  update({ followIds: ids, following: true, followAuto: false, selected: ids.length === 1 ? state.selected : null, panel: state.panel === 'trail' ? null : state.panel, trail: null });
  restart();
  applyFollow(true);
}

export function stopFollowing() {
  // Stopping the camera while it picks on its own turns Follow riders off.
  if (state.followAuto && state.autoCamera) setAutoCamera(false);
  update({ following: false, followAuto: false, followIds: [] });
}

/** "Follow riders": the camera picks who to show by itself, live and while the replay plays. */
export function setAutoCamera(on: boolean) {
  try { localStorage.setItem('corduroy.autoCamera', on ? '1' : '0'); } catch { /* fine */ }
  tookOverAt = -Infinity;
  playStartedAt = performance.now();
  resetDirector();
  wide = false;
  update({ autoCamera: on, following: false, followAuto: false, followIds: [], ...(on ? { selected: null } : {}) });
  if (!on) return;
  autoFollow();
  // Nobody to show right now: the whole mountain until someone rides.
  if (!state.following) fitResort(true);
}

// ---------------------------------------------------------------- on its own
//
// With Keep skiers in view on, everyone skiing stays in view, live and while
// the replay plays (on the TV the director picks instead). Off, the map never
// moves by itself, except
// that playing the replay follows whoever is on a run, as it always has.
// A tapped rider, a drag of the map, the timeline or a run picked always
// wins: the camera steps aside, and comes back once the viewer has let go.

/** Back on its own after the viewer leaves the map alone this long. */
const LET_GO_LIVE_MS = 45_000;
const LET_GO_REPLAY_MS = 15_000;

/** The last time the viewer had the camera (performance.now ms). */
let tookOverAt = -Infinity;
let playStartedAt = -Infinity;
let wasPlaying = false;
/** Dragging everyone's timeline: the camera goes along like it does playing, until this long after the last move. */
const SCRUB_HOLD_MS = 1500;
let scrubbedAt = -Infinity;

/** The last time the viewer moved the timeline or pressed Play (performance.now ms): a "show me this" that wins over an earlier touch of the map. */
let timelineAt = -Infinity;
export function noteTimeline() { timelineAt = performance.now(); }

/** The timeline was dragged with nobody picked: the camera follows whoever is on a run, as when playing. */
export function noteScrub() {
  const now = performance.now();
  timelineAt = now;
  if (now - scrubbedAt > SCRUB_HOLD_MS && !state.playing) { playStartedAt = now; resetDirector(); }
  scrubbedAt = now;
}

/** A new day or resort on screen: the camera may pick on its own again. */
export function resetAutoFollow() {
  tookOverAt = -Infinity;
  resetDirector();
  if (state.followAuto) update({ followAuto: false, following: false, followIds: [] });
}

/** Playing the replay with Follow riders off: the tapped rider, else whoever is on a run or lift. */
function replayTargets(): string[] {
  const T = viewT();
  const sel = state.selected;
  if (sel) return riderNow(sel).pos ? [sel] : [];
  const out: string[] = [];
  for (const [id, segs] of state.segments) {
    if (!state.riders.has(id) || !riderNow(id).pos) continue;
    if (segs.some((g) => g.type !== 'idle' && g.type !== 'walk' && g.type !== 'hop' && g.start <= T && T <= g.end)) out.push(id);
  }
  return out;
}

/** Keep skiers in view: everyone skiing at the map's time (moving, or stopped
 *  for a moment), not someone not seen lately, off the mountain or on the drive home. */
function everyoneSkiing(): string[] {
  const out: string[] = [];
  for (const id of state.riders.keys()) {
    const n = riderNow(id);
    if (n.pos && (n.look === 'riding' || n.look === 'paused') && !onRoad(id)) out.push(id);
  }
  return out;
}

/** The day's highlights: whoever is on the one playing. */
function highlightTargets(): string[] {
  const h = state.highlights!;
  return h.list[h.i] ? h.list[h.i].riders.filter((id) => state.riders.has(id) && riderNow(id).pos) : [];
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

function take(ids: string[]) {
  if (state.followAuto && state.following && sameIds(ids, state.followIds)) return;
  // Someone joining or leaving the riders on screen: the camera drifts over, no cut.
  const joined = state.followAuto && state.following && ids.some((id) => state.followIds.includes(id));
  update({ followAuto: true, following: true, followIds: ids });
  if (joined) return;
  restart();
  if (ids.length) applyFollow(true);
}

/** Start, update or end the camera picking on its own. Called on every change. */
export function autoFollow() {
  const now = performance.now();
  if (state.playing && !wasPlaying) { playStartedAt = now; resetDirector(); }
  wasPlaying = state.playing;
  // The TV's show frames every beat itself (reel.ts).
  if (state.reel) {
    if (state.followAuto || state.following) update({ followAuto: false, following: false, followIds: [] });
    return;
  }
  if (state.followAuto && !state.following) {
    // Dragged, the timeline, a run picked: the viewer took over until they let go.
    tookOverAt = now;
    update({ followAuto: false, followIds: [] });
    return;
  }
  // Following someone the viewer chose, or looking at a run: theirs.
  if ((state.following && !state.followAuto) || state.trail) {
    tookOverAt = now;
    if (state.followAuto) update({ followAuto: false, following: false, followIds: [] });
    return;
  }
  // A finger on the map: nobody new to show until it lifts.
  if (handOnMap()) return;
  // The highlights always follow their own pick (moving the map leaves them).
  const h = state.highlights;
  if (state.playing && h && !h.done) {
    const ids = highlightTargets();
    // Between runs: hold on whoever was, the next is a jump away.
    if (ids.length || !state.followAuto) take(ids);
    return;
  }
  const live = showingLive();
  // Paused in the replay: the camera rests where it is (dragging everyone's
  // timeline counts as playing). Live, only with Follow riders on.
  const auto = state.autoCamera || state.tv;
  const going = state.playing || (!state.selected && now - scrubbedAt < SCRUB_HOLD_MS);
  const may = !state.dayLoading && !!state.pkg && (live ? auto : going);
  const hands = Math.max(tookOverAt, viewerTouchedAt());
  const free = (going && hands < playStartedAt) || now - hands > (live ? LET_GO_LIVE_MS : LET_GO_REPLAY_MS);
  if (!may || !free) {
    if (state.followAuto) update({ followAuto: false, following: false, followIds: [] });
    return;
  }
  // A tapped rider: just them while their card is open.
  const sel = state.selected;
  if (sel) {
    const n = riderNow(sel);
    const ok = n.pos && (live ? n.look === 'riding' : n.look !== 'away');
    take(ok ? [sel] : state.followAuto ? state.followIds : []);
    return;
  }
  if (!auto) {
    // The replay without Keep skiers in view: whoever is on a run, as before.
    const ids = replayTargets();
    if (ids.length || !state.followAuto) take(ids);
    return;
  }
  if (!state.tv) {
    // Keep skiers in view: all of them at once; nobody skiing, the whole mountain.
    const ids = everyoneSkiing();
    if (!ids.length) { goWide(); return; }
    wide = false;
    take(ids);
    return;
  }
  const shot = pickShot();
  // Nothing worth a shot yet: hold where the camera is.
  if (!shot) return;
  if (shot.wide) { goWide(); return; }
  wide = false;
  take(shot.ids);
}

/** The whole mountain, on its own. */
function goWide() {
  if (state.followAuto && state.following && !state.followIds.length && wide) return;
  update({ followAuto: true, following: true, followIds: [] });
  restart();
  cam = null;
  wide = true;
  fitResort(true);
}

/** The camera is on the whole mountain. */
let wide = false;

// ---------------------------------------------------------------- the camera

/** Framing several riders: this much room (px) at each edge, so the name tags under their dots fit. */
const NAME_ROOM_PX = 70;
/** How far ahead of a moving rider the map leaves room. */
const AHEAD_S = 30;
/** Room around them: this much plus a stretch that grows with speed. */
const ROOM_M = 80;
const ROOM_PER_MPS = 20;
const MIN_ROOM_M = 120;
const MAX_ROOM_M = 650;
const MIN_ZOOM = 12;
const MAX_ZOOM_PHONE = 16.2;
/** On the TV, never closer than the show's replays: wide enough to see the slope from the couch. */
const maxZoom = () => (state.tv ? 15.2 : MAX_ZOOM_PHONE);
/** Zooming in waits for a clear change, so speed wobbles don't pump the map. */
const ZOOM_IN_SLACK = 0.45;
const ZOOM_OUT_SLACK = 0.12;

let last = '';
/** Speed, smoothed: the fastest followed rider's, eased over the last pings. */
let speed = 0;
/** The viewer's own pinch while following: kept as a nudge on the chosen zoom. */
let zoomNudge = 0;
let lastTarget: number | null = null;

function restart() {
  last = '';
  speed = 0;
  zoomNudge = 0;
  lastTarget = null;
}

/** Pinching while the map follows keeps the viewer's zoom, nudged from ours. */
export function watchFollowZoom() {
  mapFollow.again = () => { last = ''; framed = ''; applyFollow(true); };
  map.on('zoomend', (e) => {
    if (!(e as { originalEvent?: Event }).originalEvent || !state.following || lastTarget === null) return;
    zoomNudge = Math.max(-3, Math.min(3, map.getZoom() - lastTarget));
  });
}

/** Which way a rider is heading, from their last few seconds of track (unit east, north), or null. */
function heading(id: string): [number, number] | null {
  const tr = state.tracks.get(id);
  if (!tr || tr.t.length < 2) return null;
  const n = isLive() ? tr.t.length - 1 : idxAt(tr.t, viewT());
  if (n < 1) return null;
  let j = n - 1;
  while (j > 0 && tr.t[n] - tr.t[j] < 6000) j--;
  const dy = (tr.lat[n] - tr.lat[j]) * 111_320;
  const dx = (tr.lon[n] - tr.lon[j]) * 111_320 * Math.cos((tr.lat[n] * Math.PI) / 180);
  const d = Math.hypot(dx, dy);
  return d >= 4 ? [dx / d, dy / d] : null;
}

function offset(p: { lon: number; lat: number }, east: number, north: number): [number, number] {
  return [p.lon + east / (111_320 * Math.cos((p.lat * Math.PI) / 180)), p.lat + north / 111_320];
}

/** Keep the followed riders in view. Called on every change; moves only when they moved. */
export function applyFollow(first = false) {
  if (!map || !state.following || !state.followIds.length) return;
  // A finger on the map: hold still, so a drag takes hold and lets go of them (ui/App.tsx).
  if (handOnMap()) return;
  if (stretchCameraOn()) { stretchCamera(); return; }
  if (state.playing) { replayCamera(first); return; }
  cam = null;
  const pts: [number, number][] = [];
  const here: { lon: number; lat: number }[] = [];
  let fast = 0;
  for (const id of state.followIds) {
    const n = riderNow(id);
    if (!n.pos) continue;
    here.push(n.pos);
    pts.push([n.pos.lon, n.pos.lat]);
    const v = n.look === 'riding' ? n.spd ?? 0 : 0;
    fast = Math.max(fast, v);
    const dir = v > 1.5 ? heading(id) : null;
    if (dir) pts.push(offset(n.pos, dir[0] * v * AHEAD_S, dir[1] * v * AHEAD_S));
  }
  if (!pts.length) return;
  const key = pts.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(';');
  if (key === last && !first) return;
  last = key;
  // Out on the road (0.9.26): along with them, at a zoom that shows the road.
  const road = state.followIds.length === 1 ? onRoad(state.followIds[0]) : null;
  if (road) { showOnRoad(road, !first); return; }
  speed = first ? fast : speed * 0.7 + fast * 0.3;

  // Follow me, at the resort, from a standstill: look up the slope you're on.
  if (first && state.followIds.length === 1 && state.followIds[0] === state.me?.rider.id && fast < 1.5 && atResort(here[0].lon, here[0].lat)) {
    void lookUphillFrom(here[0].lon, here[0].lat, 15.5);
    return;
  }

  // Room around the middle of them, more the faster they go.
  const room = Math.max(MIN_ROOM_M, Math.min(MAX_ROOM_M, ROOM_M + speed * ROOM_PER_MPS));
  const mid = { lon: here.reduce((a, p) => a + p.lon, 0) / here.length, lat: here.reduce((a, p) => a + p.lat, 0) / here.length };
  pts.push(offset(mid, -room, -room), offset(mid, room, room));

  const now = map.getZoom();
  // Two or more: room at the edges for the name tags under their dots.
  const margin = here.length > 1 ? NAME_ROOM_PX : 0;
  const f = frameRotated(pts, map.getBearing(), maxZoom(), (fit) => {
    const target = Math.max(MIN_ZOOM, Math.min(maxZoom(), fit));
    lastTarget = target;
    const want = Math.max(MIN_ZOOM, Math.min(17, target + zoomNudge));
    // Out at once when they would leave the screen, in only on a clear change.
    if (first || want < now - ZOOM_OUT_SLACK || want > now + ZOOM_IN_SLACK) return want;
    return Math.min(now, fit + zoomNudge);
  }, margin, here.length > 1 ? clearOfButtons() : undefined);
  if (!f) return;
  map.easeTo({ center: f.center, zoom: f.zoom, duration: first ? 800 : 900, freezeElevation: true });
}

// ---------------------------------------------------------------- the stretch camera
//
// Looking back, the camera frames one whole stretch and holds still while
// the time moves through it (Aaron's brother: "zoom in to hold the entire
// run, and hold still while you track through the whole run").

/** Room around a framed stretch, so a short one isn't framed nose-close (m each way from its middle). */
const STRETCH_ROOM_M = 150;
/** Room around riders standing still, when they have to be brought back into view. */
const STAND_ROOM_M = 250;
/** Extra margin around the framed stretch (px): room for the dot and its name at either end. */
const STRETCH_MARGIN_PX = 44;

/** The stretch framed last (who and when), and when (performance.now ms). */
let framed = '';
let framedAt = -Infinity;

/** The next stretch is framed even if it's the one framed last (a run picked on the timeline). */
export function reframeStretch() { framed = ''; }

/** Looking back, not the highlights and not Follow the action picking shots. */
function stretchCameraOn(): boolean {
  if (showingLive()) return false;
  if (state.highlights && !state.highlights.done) return false;
  if (state.followAuto && (state.autoCamera || state.tv)) return false;
  return true;
}

/** Riders' track points between a and b (thinned). */
function trackBetween(ids: string[], a: number, b: number): [number, number][] {
  const out: [number, number][] = [];
  for (const id of ids) {
    const tr = state.tracks.get(id);
    if (!tr || !tr.t.length) continue;
    const i0 = Math.max(0, idxAt(tr.t, a)), i1 = Math.min(tr.t.length - 1, idxAt(tr.t, b) + 1);
    const step = Math.max(1, Math.floor((i1 - i0) / 150));
    for (let i = i0; i <= i1; i += step) out.push([tr.lon[i], tr.lat[i]]);
  }
  return out;
}

/** Every one of these points inside the free part of the map (not under the cards). */
function allInView(pts: [number, number][]): boolean {
  const pad = uiPadding();
  const c = map.getContainer();
  return pts.every(([lon, lat]) => {
    const p = map.project([lon, lat]);
    return p.x >= pad.left + 12 && p.x <= c.clientWidth - pad.right - 12 && p.y >= pad.top + 12 && p.y <= c.clientHeight - pad.bottom - 12;
  });
}

function frame(pts: [number, number][], room: number) {
  if (!pts.length) return;
  let lon = 0, lat = 0;
  for (const p of pts) { lon += p[0]; lat += p[1]; }
  const mid = { lon: lon / pts.length, lat: lat / pts.length };
  fitRotated([...pts, offset(mid, -room, -room), offset(mid, room, room)], map.getBearing(), { maxZoom: maxZoom(), duration: 900, margin: STRETCH_MARGIN_PX });
  settle(pts, framed, 3);
}

/**
 * Tilted in 3D, the framing above is only a first guess: it measures the map
 * as if seen from straight above, and the near half of a tilted map is drawn
 * bigger (the bottom of a run fell off the screen). Once the camera stops,
 * look where the stretch really landed and zoom and move until it fits.
 */
function settle(pts: [number, number][], key: string, tries: number) {
  if (map.getPitch() < 1 || tries <= 0) return;
  const at = performance.now();
  map.once('moveend', () => {
    // Another stretch since, the viewer took the map, or nobody is followed any more (a photo shown on the map): leave it.
    if (!state.following || framed !== key || viewerTouchedAt() > at || handOnMap() || !stretchCameraOn()) return;
    const pad = uiPadding(), m = STRETCH_MARGIN_PX * 0.6;
    const c = map.getContainer();
    const left = pad.left + m, right = c.clientWidth - pad.right - m, top = pad.top + m, bottom = c.clientHeight - pad.bottom - m;
    if (!(right > left && bottom > top)) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      const s = map.project(p);
      if (!Number.isFinite(s.x) || !Number.isFinite(s.y)) continue;
      x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); y0 = Math.min(y0, s.y); y1 = Math.max(y1, s.y);
    }
    if (!(x1 >= x0)) return;
    const fits = x0 >= left - 2 && x1 <= right + 2 && y0 >= top - 2 && y1 <= bottom + 2;
    const s = Math.min((right - left) / Math.max(x1 - x0, 1), (bottom - top) / Math.max(y1 - y0, 1));
    // In view and not much too small: done.
    if (fits && s < 1.6) return;
    const z = map.getZoom();
    const zoom = Math.max(MIN_ZOOM, Math.min(maxZoom(), z + Math.max(-2, Math.min(1, Math.log2(s) - 0.05))));
    // Move the stretch's middle to the middle of the free area.
    const cx = c.clientWidth / 2 + ((x0 + x1) / 2 - (left + right) / 2);
    const cy = c.clientHeight / 2 + ((y0 + y1) / 2 - (top + bottom) / 2);
    const center = map.unproject([cx, Math.max(c.clientHeight * 0.25, Math.min(c.clientHeight, cy))]);
    if (!Number.isFinite(center.lng) || !Number.isFinite(center.lat)) return;
    map.easeTo({ center, zoom, duration: 500, freezeElevation: true });
    settle(pts, key, tries - 1);
  });
}

function stretchCamera() {
  const T = viewT();
  // One rider's day open: their stretches. Else everyone's, framing whoever was out on it.
  const one = state.selected && state.followIds.includes(state.selected) ? state.selected : null;
  const st = stretchAt(stretchesOf(one), T);
  if (!st) return;
  const key = `${one ?? 'all'}|${st.start}`;
  if (key === framed) return;
  // The viewer moved the map since: theirs for the rest of this stretch, and the next waits until
  // they've let go. Moving the timeline or pressing Play after touching the map brings the camera back.
  const hands = viewerTouchedAt();
  if (hands > framedAt && hands > timelineAt && performance.now() - hands < LET_GO_REPLAY_MS) return;
  framed = key;
  framedAt = performance.now();
  const ids = one ? [one] : [...state.riders.keys()].filter((id) => piecesOf(id).some((p) => p.kind !== 'wait' && p.kind !== 'break' && p.start < st.end && p.end > st.start));
  if (st.kind === 'wait' || st.kind === 'break' || !ids.length) {
    // Standing still: hold, unless they're out of view.
    const here: [number, number][] = [];
    for (const id of one ? [one] : state.followIds) { const n = riderNow(id); if (n.pos) here.push([n.pos.lon, n.pos.lat]); }
    if (here.length && !allInView(here)) frame(here, STAND_ROOM_M);
    return;
  }
  frame(trackBetween(ids, st.start, st.end), STRETCH_ROOM_M);
}

/** The screen's edges, with the map buttons on the right kept clear on a phone, so nobody framed hides behind them. */
function clearOfButtons() {
  const pad = uiPadding();
  const ctl = document.querySelector('.controls:not(.is-hidden)')?.getBoundingClientRect();
  if (ctl && ctl.width && window.innerWidth < 900) pad.right = Math.max(pad.right, window.innerWidth - ctl.left + 6);
  return pad;
}

// ---------------------------------------------------------------- the replay camera
//
// Playing the day's highlights, or Follow the action picking shots: a calm camera, like a steady
// follow shot. It glides after a point a little ahead of the riders, eased
// over about a second, so the riders sit still on screen while the mountain
// slides by. One zoom for a whole run (out only if someone would leave the
// screen, never in), never turning, and one smooth glide to the next run.

/** How quickly the camera catches up with where it's going (real seconds). */
const CAM_EASE_S = 0.9;
const ZOOM_EASE_S = 1.6;
/** The riders' heading and speed: over this much of their track. */
const PACE_MS = 20_000;
/** Moving to the next run. */
const GLIDE_MS = 1100;
/** A jump in the replay clock bigger than this is a cut to another moment. */
const CUT_MS = 90_000;

let cam: { x: number; y: number; z: number; zWant: number; t: number; T: number; rate: number; shot: string; outAt: number; glideUntil: number } | null = null;

/** The followed riders now, with where they're heading (mercator per track ms) and how fast (m/s, the run's average). */
function riders(T: number) {
  const out: { x: number; y: number; vx: number; vy: number; lon: number; lat: number; spd: number; seg: number }[] = [];
  for (const id of state.followIds) {
    const n = riderNow(id);
    const tr = state.tracks.get(id);
    if (!n.pos || !tr) continue;
    const m = maplibregl.MercatorCoordinate.fromLngLat([n.pos.lon, n.pos.lat]);
    const j = Math.max(0, idxAt(tr.t, T - PACE_MS));
    const back = maplibregl.MercatorCoordinate.fromLngLat([tr.lon[j], tr.lat[j]]);
    const dt = T - tr.t[j];
    // The one starting now over the one just ending (a run starts where the lift ends).
    const g = (state.segments.get(id) ?? []).find((x) => x.type !== 'idle' && x.start <= T && T < x.end);
    const spd = g && g.end > g.start ? g.distance_m / ((g.end - g.start) / 1000) : (n.spd ?? 0);
    out.push({ x: m.x, y: m.y, vx: dt > 1000 ? (m.x - back.x) / dt : 0, vy: dt > 1000 ? (m.y - back.y) / dt : 0, lon: n.pos.lon, lat: n.pos.lat, spd, seg: g?.start ?? 0 });
  }
  return out;
}

/** The zoom for a shot: room around them for the run's pace, all of them in view. */
function shotZoom(rs: ReturnType<typeof riders>): number {
  const spd = Math.max(...rs.map((r) => r.spd));
  const room = Math.max(MIN_ROOM_M, Math.min(MAX_ROOM_M, ROOM_M + spd * ROOM_PER_MPS));
  const pts: [number, number][] = [];
  for (const r of rs) pts.push([r.lon, r.lat], offset(r, -room, -room), offset(r, room, room));
  const f = frameRotated(pts, map.getBearing(), maxZoom(), undefined, rs.length > 1 ? NAME_ROOM_PX : 0);
  return f ? Math.max(MIN_ZOOM, Math.min(maxZoom(), f.zoom)) : map.getZoom();
}

/** Anyone at the very edge of the free area. */
function nearEdge(rs: ReturnType<typeof riders>): boolean {
  const pad = uiPadding();
  const c = map.getContainer();
  const w = c.clientWidth - pad.left - pad.right, h = c.clientHeight - pad.top - pad.bottom;
  return rs.some((r) => {
    const p = map.project([r.lon, r.lat]);
    return p.x < pad.left + w * 0.06 || p.x > pad.left + w * 0.94 || p.y < pad.top + h * 0.06 || p.y > pad.top + h * 0.94;
  });
}

/** The map's center that puts this point in the middle of the free area at this zoom. */
function centerFor(x: number, y: number, z: number): maplibregl.LngLat | null {
  const ll = new maplibregl.MercatorCoordinate(x, y).toLngLat();
  const f = frameRotated([[ll.lng, ll.lat], [ll.lng, ll.lat]], map.getBearing(), 22, () => z);
  return f?.center ?? null;
}

function replayCamera(first: boolean) {
  const T = viewT();
  const rs = riders(T);
  if (!rs.length) return;
  const nowMs = performance.now();
  const h = state.highlights;
  const shot = `${state.followIds.join(',')}|${h && !h.done ? h.i : ''}|${rs[0].seg}`;
  const mx = rs.reduce((a, r) => a + r.x, 0) / rs.length, my = rs.reduce((a, r) => a + r.y, 0) / rs.length;
  const vx = rs.reduce((a, r) => a + r.vx, 0) / rs.length, vy = rs.reduce((a, r) => a + r.vy, 0) / rs.length;
  if (first || !cam || Math.abs(T - cam.T) > CUT_MS) {
    // A new moment: one glide there, at the zoom for this run.
    const z = shotZoom(rs);
    const rate = cam?.rate ?? 20;
    const lead = CAM_EASE_S * 1000 * rate;
    const x = mx + vx * lead, y = my + vy * lead;
    const c = centerFor(x, y, z);
    cam = { x, y, z, zWant: z, t: nowMs, T, rate, shot, outAt: 0, glideUntil: nowMs + GLIDE_MS };
    if (c) map.easeTo({ center: c, zoom: z, duration: GLIDE_MS, freezeElevation: true });
    return;
  }
  const dt = Math.min(500, Math.max(1, nowMs - cam.t));
  // How fast the replay runs (track ms per real ms), for how far ahead to aim.
  if (T > cam.T) cam.rate = cam.rate * 0.9 + Math.min(80, (T - cam.T) / dt) * 0.1;
  cam.t = nowMs;
  cam.T = T;
  if (shot !== cam.shot) {
    // The next run or lift: its own zoom, eased in.
    cam.shot = shot;
    cam.zWant = shotZoom(rs);
  } else if (nowMs - cam.outAt > 1500 && nearEdge(rs)) {
    // Someone is about to leave the screen: out a little, never back in during the run.
    cam.outAt = nowMs;
    cam.zWant = Math.max(MIN_ZOOM, cam.zWant - 0.4);
  }
  // Aim ahead by as much as the easing lags behind, so they stay in the middle.
  const lead = CAM_EASE_S * 1000 * cam.rate;
  const tx = mx + vx * lead, ty = my + vy * lead;
  const a = 1 - Math.exp(-dt / (CAM_EASE_S * 1000));
  const az = 1 - Math.exp(-dt / (ZOOM_EASE_S * 1000));
  cam.x += (tx - cam.x) * a;
  cam.y += (ty - cam.y) * a;
  cam.z += (cam.zWant - cam.z) * az;
  // Gliding to this run, or the map turning into 3D: let that finish.
  if (nowMs < cam.glideUntil || map.isEasing()) return;
  const c = centerFor(cam.x, cam.y, cam.z);
  if (c) map.jumpTo({ center: c, zoom: cam.z });
}

/** Where the viewer is: their own dot when they're out riding now, else the
 *  browser's location when this site may already read it (never asks). */
export async function viewerPosition(): Promise<{ lon: number; lat: number } | null> {
  const me = state.me?.rider.id;
  if (me && isLive() && state.date === state.today) {
    const n = riderNow(me);
    if (n.pos && (n.look === 'riding' || n.look === 'paused')) return n.pos;
  }
  try {
    if (!navigator.geolocation || !navigator.permissions) return null;
    const p = await navigator.permissions.query({ name: 'geolocation' });
    if (p.state !== 'granted') return null;
    return await new Promise((resolve) => navigator.geolocation.getCurrentPosition(
      (g) => resolve({ lon: g.coords.longitude, lat: g.coords.latitude }),
      () => resolve(null),
      { maximumAge: 120_000, timeout: 5000 },
    ));
  } catch {
    return null;
  }
}

const followingSomeone = () => state.following && state.followIds.length > 0;

let openedOn: string | null = null;

/** Opening the map at the resort you're at: on you, looking up your slope.
 *  Once per resort shown, and never after the viewer moved the map. */
export async function openOnViewer() {
  const id = state.pkg?.resort.id;
  if (!id || openedOn === id || viewerMoved() || followingSomeone()) return;
  const pos = await viewerPosition();
  if (!pos || state.pkg?.resort.id !== id || openedOn === id || viewerMoved() || followingSomeone()) return;
  if (!atResort(pos.lon, pos.lat)) return;
  openedOn = id;
  await lookUphillFrom(pos.lon, pos.lat, 15);
}

/** A selected rider hidden behind the cards (their card just opened, say) slides into view. */
export function keepSelectedInView() {
  const id = state.selected;
  // Not while the map is moving there already (a stretch picked on the timeline being framed).
  if (!id || !map || followingSomeone() || map.isEasing() || handOnMap()) return;
  const p = riderNow(id).pos;
  if (!p) return;
  const pt = map.project([p.lon, p.lat]);
  const pad = uiPadding();
  const h = map.getContainer().clientHeight;
  if (pt.y > h - pad.bottom - 28 || pt.y < pad.top + 28) focusOn(p.lon, p.lat);
}
