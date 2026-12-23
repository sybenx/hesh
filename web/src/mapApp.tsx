// The live map: everything except the landing page, loaded as one chunk.
import { render } from 'preact';
import { createMap, fitPoints, viewerMoveCount } from './map/map';
import { drawLiveEdge, drawTail, drawTracks, updateTrackTime } from './map/tracks';
import { showingLive } from './derive';
import { GLIDE_FOR_MS } from './glide';
import { riderNow } from './replay';
import { drawRiders, watchCamera } from './map/riders';
import { applyFollow, autoFollow, keepSelectedInView, watchFollowZoom } from './map/follow';
import { setHideClosed, setStatusShown } from './map/status';
import { drawMedia } from './map/media';
import { drawWrecks } from './map/wrecks';
import { drawBookmarks } from './bookmarks';
import { drawSpots } from './spots';
import { drawRoads } from './map/roads';
import { serverNow, state, subscribe, update } from './store';
import { hasMountains, onDayShown, openMountain, openMountains, startLive } from './live';
import { drawMountains, installMountains } from './map/mountains';
import { App } from './ui/App';
import { watchFrames } from './frames';
import { installBack } from './back';

/** Today live (or no day picked): lifts say "on hold" or "opens later" and cards say Open or Closed. Closed runs and lifts fade either way. */
function isToday(): boolean {
  return (!state.date || !state.today || state.date === state.today) && state.viewTime === null;
}

export function startMap() {
  const map = createMap(document.getElementById('map')!);

  let lastRev = -1;
  let lastTail = -1;
  let lastTv = state.tv;
  subscribe((clockOnly) => {
    if (state.tv !== lastTv) { lastTv = state.tv; measure(); }
    setStatusShown(map, isToday());
    if (state.tracksRev !== lastRev) {
      lastRev = state.tracksRev;
      lastTail = state.tailRev;
      drawTracks();
    } else if (state.tailRev !== lastTail) {
      lastTail = state.tailRev;
      drawTail();
    }
    updateTrackTime();
    drawRiders();
    drawMedia();
    drawWrecks();
    drawBookmarks();
    drawSpots();
    drawRoads();
    drawMountains();
    autoFollow();
    applyFollow();
    drawLiveEdge();
    // The cards keep their size while only the time moves (ResizeObserver
    // catches the rest): measuring them every frame of a replay forced a layout.
    if (clockOnly) keepSelectedInView();
    else measure();
    if (!glideRaf && gliding()) glideRaf = requestAnimationFrame(glideTick);
  });

  // Live, while someone is riding: move their dots smoothly between the
  // phone's positions, about 20 times a second.
  let glideRaf = 0;
  let glideAt = 0;
  let edgeAt = 0;
  function gliding(): boolean {
    if (!showingLive()) return false;
    const now = serverNow();
    for (const ls of state.lastSeen.values()) {
      if (ls.state === 'riding' && !ls.stale && ls.fix && now - ls.fix.t < GLIDE_FOR_MS) return true;
    }
    return false;
  }
  function glideTick(ts: number) {
    glideRaf = 0;
    if (!gliding()) return;
    if (ts - glideAt >= 50) {
      glideAt = ts;
      drawRiders();
    }
    // The line to the dot redraws the whole map: a few times a second is plenty.
    if (ts - edgeAt >= 250) {
      edgeAt = ts;
      drawLiveEdge();
    }
    glideRaf = requestAnimationFrame(glideTick);
  }
  map.on('load', () => { lastRev = -1; drawTracks(); });
  watchCamera();
  watchFollowZoom();
  watchFrames(map);
  // Pinched far out with nobody skiing (someone on the drive home may be out there): all the mountains.
  installMountains(openMountain, () => { if (hasMountains() && state.phase === 'ready' && !state.tv && !state.trips.some((t) => t.status === 'current')) openMountains(); });
  setHideClosed(map, state.hideClosed);
  setStatusShown(map, isToday());

  render(<App />, document.getElementById('ui')!);
  // Handy for debugging and the headless checks.
  (window as unknown as { corduroyStore: unknown }).corduroyStore = { state, update, riderNow, map };

  // Tell the map how much room the floating UI takes, for fitting.
  const root = document.documentElement;
  function measure() {
    if (state.tv) {
      // The TV's own graphics: a little at the top, the lower third and the bar at the bottom.
      root.style.setProperty('--ui-top', `${Math.round(window.innerHeight * 0.06)}px`);
      root.style.setProperty('--ui-bottom', `${Math.round(window.innerHeight * 0.3)}px`);
      return;
    }
    const top = document.querySelector('.topbar')?.getBoundingClientRect();
    const card = document.querySelector('.bottom')?.getBoundingClientRect();
    if (top) root.style.setProperty('--ui-top', `${top.bottom}px`);
    // A rider's card pulled up over the map to look through their photos
    // leaves the map where it was: framing them above it would push them
    // under the top bar and leave them there once the card closes.
    if (document.querySelector('.sheet.pulled')) return;
    if (card) root.style.setProperty('--ui-bottom', `${Math.max(0, window.innerHeight - card.top)}px`);
    keepSelectedInView();
  }
  const ro = new ResizeObserver(measure);
  ro.observe(document.querySelector('.topbar')!);
  ro.observe(document.querySelector('.bottom')!);
  window.addEventListener('resize', measure);
  measure();

  // The map as it opens, once: someone just watching while people are out
  // lands on them. Highlights never start on their own (only Highlights or
  // the TV). A few seconds' wait lets the live stream say who is out.
  let firstDay = true;
  onDayShown(() => {
    if (!firstDay) return;
    firstDay = false;
    const asked = new URLSearchParams(location.search);
    if (state.tv || asked.has('chat') || asked.has('moment') || asked.has('tv')) return;
    const moves = viewerMoveCount();
    setTimeout(() => {
      if (state.panel || state.selected || state.highlights || state.following || state.viewer || viewerMoveCount() !== moves) return;
      if (state.me || !showingLive()) return;
      const out: [number, number][] = [];
      for (const id of state.riders.keys()) {
        const n = riderNow(id);
        if (n.pos && n.look === 'riding') out.push([n.pos.lon, n.pos.lat]);
      }
      if (out.length) fitPoints(out, 60);
    }, 2500);
  });

  installBack();
  void startLive();
}
