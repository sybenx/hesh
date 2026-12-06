// The live map: everything except the landing page, loaded as one chunk.
import { render } from 'preact';
import { createMap } from './map/map';
import { drawTail, drawTracks, updateTrackTime } from './map/tracks';
import { drawRiders, watchCamera } from './map/riders';
import { applyFollow, autoFollow, keepSelectedInView, watchFollowZoom } from './map/follow';
import { setHideClosed } from './map/status';
import { drawMedia } from './map/media';
import { state, subscribe, update } from './store';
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
    measure();
  });
  map.on('load', () => { lastRev = -1; drawTracks(); });
  watchCamera();
  watchFollowZoom();
  setHideClosed(map, state.hideClosed);

  render(<App />, document.getElementById('ui')!);
  // Handy for debugging and the headless checks.
  (window as unknown as { corduroyStore: unknown }).corduroyStore = { state, update };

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
