// The live map: everything except the landing page, loaded as one chunk.
import { render } from 'preact';
import { createMap } from './map/map';
import { drawLiveEdge, drawTail, drawTracks, updateTrackTime } from './map/tracks';
import { showingLive } from './derive';
import { GLIDE_FOR_MS } from './glide';
import { riderNow } from './replay';
import { drawRiders, watchCamera } from './map/riders';
import { applyFollow, autoFollow, keepSelectedInView, watchFollowZoom } from './map/follow';
import { setHideClosed } from './map/status';
import { drawMedia } from './map/media';
import { serverNow, state, subscribe, update } from './store';
import { startLive } from './live';
import { App } from './ui/App';

export function startMap() {
  const map = createMap(document.getElementById('map')!);

  let lastRev = -1;
  let lastTail = -1;
  subscribe(() => {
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
    autoFollow();
    applyFollow();
    drawLiveEdge();
    measure();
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
  setHideClosed(map, state.hideClosed);

  render(<App />, document.getElementById('ui')!);
  // Handy for debugging and the headless checks.
  (window as unknown as { corduroyStore: unknown }).corduroyStore = { state, update, riderNow };

  // Tell the map how much room the floating UI takes, for fitting.
  const root = document.documentElement;
  function measure() {
    const top = document.querySelector('.topbar')?.getBoundingClientRect();
    const card = document.querySelector('.bottom')?.getBoundingClientRect();
    if (top) root.style.setProperty('--ui-top', `${top.bottom}px`);
    if (card) root.style.setProperty('--ui-bottom', `${Math.max(0, window.innerHeight - card.top)}px`);
    keepSelectedInView();
  }
  const ro = new ResizeObserver(measure);
  ro.observe(document.querySelector('.topbar')!);
  ro.observe(document.querySelector('.bottom')!);
  window.addEventListener('resize', measure);
  measure();

  void startLive();
}
