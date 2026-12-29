// The map's floating UI. Map side: top bar, map buttons, cards under the top
// bar, the bottom card (or a rider's card, a run's card), floating chat, and
// the sheets the map opens. The entry screens (joining, You, the day picker,
// sharing, the watcher's menu, a day's summary) mount in the marked block.
import { useEffect } from 'preact/hooks';
import { showingLive } from '../derive';
import { map } from '../map/map';
import { highlightTrail, trailAt } from '../map/trails';
import { installHold, moveSpot } from '../spots';
import { state, update } from '../store';
import { BottomCard } from './BottomCard';
import { Chat } from './Chat';
import { useStore } from './common';
import { Controls } from './Controls';
import { MapMenu } from './MapMenu';
import { MediaViewer } from './MediaViewer';
import { MomentCard } from './MomentCard';
import { TopRecordCard } from './RecordCards';
import { foldRiderCard, riderCardOpen, RiderSheet } from './RiderSheet';
import { RunsLifts } from './RunsLifts';
import { RidingNow, SaveOffer, usePlayer } from './Timeline';
import { BackToMountain, FollowBanner } from './Together';
import { SkiDayBar } from './SkiDay';
import { SpotCard } from './SpotCard';
import { TrailCard } from './TrailCard';
import { NoSignal, TopBar } from './TopBar';
import { TvPick, TvView } from './TvView';
// Entry screens (web entry builder):
import { GroupSheet } from './GroupSheet';
import { EntryScreens } from './EntryScreens';

/** How long a tap on the map waits for a second one (a double-tap zooms instead). */
const TAP_WAIT_MS = 250;

function Notice() {
  const s = useStore();
  if (s.phase === 'error') {
    return <div class="notice glass"><h2>Can't reach the map</h2><p>Check the connection. It will keep trying.</p></div>;
  }
  return null;
}

function Toast() {
  const s = useStore();
  return s.toast ? <div class="toast" role="status">{s.toast}</div> : null;
}

/** The bottom card is the timeline: looking back at a day, not its highlights. */
function timelineShown(): boolean {
  return !showingLive() && state.phase === 'ready' && !!state.date && !(state.highlights && state.highlights.date === state.date);
}

/** What sits at the bottom: a rider's card, a run's card, or the bottom card (nothing while writing in chat).
 *  Looking back, a tapped rider's day is on the timeline (Timeline.tsx); their
 *  whole card opens from there and folds back to it. */
function Bottom() {
  const s = useStore();
  let body = <><SkiDayBar /><BottomCard /></>;
  if (s.panel === 'chat') body = <></>;
  else if (s.panel === 'spot') body = <SpotCard />;
  else if (s.selected && s.riders.has(s.selected)) {
    if (!timelineShown()) body = <RiderSheet />;
    else if (riderCardOpen()) body = <RiderSheet onFold={foldRiderCard} />;
  }
  else if (s.panel === 'trail' && s.trail) body = <TrailCard />;
  return <div class={`bottom${s.panel === 'chat' ? ' is-empty' : ''}`}><MomentCard />{body}</div>;
}

export function App() {
  useEffect(() => {
    // Tapping the map: a run or lift opens its card; empty map closes cards.
    // A tap waits a moment: the first tap of a double-tap (zoom in, or tap
    // and drag to zoom) is no tap on the run under it, so a second press
    // in that moment drops it.
    // A zoom the person makes (double-tap, tap and drag, pinch) drops it
    // too, and so does a tap that comes as such a zoom ends.
    let pending: ReturnType<typeof setTimeout> | undefined;
    let zooming = false;
    let zoomEnded = 0;
    const cancel = () => { clearTimeout(pending); pending = undefined; };
    const zoomStart = (e: { originalEvent?: unknown }) => { if (e.originalEvent) { zooming = true; cancel(); } };
    const zoomEnd = () => { if (zooming) { zooming = false; zoomEnded = Date.now(); } };
    const click = (e: maplibregl.MapMouseEvent) => {
      cancel();
      if (zooming || Date.now() - zoomEnded < TAP_WAIT_MS) return;
      // Placing a pin: a tap puts it there.
      if (state.panel === 'spot') { moveSpot(e.lngLat.lng, e.lngLat.lat); return; }
      const t = trailAt(e.point);
      pending = setTimeout(() => { pending = undefined; tapped(t); }, TAP_WAIT_MS);
    };
    const tapped = (t: ReturnType<typeof trailAt>) => {
      if (t) {
        highlightTrail(t);
        update({ trail: t, panel: 'trail', selected: null });
        return;
      }
      if (state.trail) highlightTrail(null);
      if (state.selected || state.trail || state.panel === 'days' || state.panel === 'trail') {
        update({ selected: null, trail: null, panel: state.panel === 'days' || state.panel === 'trail' ? null : state.panel });
      }
    };
    // Dragging the map stops following.
    const unhold = installHold();
    const drag = () => state.following && update({ following: false, followIds: [] });
    map.on('click', click);
    map.on('touchstart', cancel);
    map.on('mousedown', cancel);
    map.on('dblclick', cancel);
    map.on('zoomstart', zoomStart);
    map.on('zoomend', zoomEnd);
    map.on('dragstart', drag);
    if (new URLSearchParams(location.search).has('chat')) update({ panel: 'chat' });
    return () => { cancel(); unhold(); map.off('click', click); map.off('touchstart', cancel); map.off('mousedown', cancel); map.off('dblclick', cancel); map.off('zoomstart', zoomStart); map.off('zoomend', zoomEnd); map.off('dragstart', drag); };
  }, []);
  const s = useStore();
  usePlayer();
  // The TV view hides everything else (styles.css: .tv-mode).
  useEffect(() => { document.documentElement.classList.toggle('tv-mode', s.tv); }, [s.tv]);
  // The run's band goes when its card does.
  useEffect(() => { if (s.panel !== 'trail' && s.panel !== 'status' && s.trail) { highlightTrail(null); update({ trail: null }); } }, [s.panel]);
  return (
    <>
      <TopBar />
      <div class="top-stack">
        <NoSignal />
        <TopRecordCard />
        <FollowBanner />
        <BackToMountain />
        <RidingNow />
        <SaveOffer />
      </div>
      <Controls />
      <Notice />
      <Chat />
      <Bottom />
      <MapMenu />
      <RunsLifts />
      <MediaViewer />

      {/* Entry screens (the web entry builder's): joining, You, the day picker,
          sharing, the watcher's menu, a day's summary. */}
      <EntryScreens />
      <GroupSheet />

      <TvPick />
      <Toast />
      {s.tv && <TvView />}
    </>
  );
}
