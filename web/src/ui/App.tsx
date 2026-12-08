// The map's floating UI. Map side: top bar, map buttons, cards under the top
// bar, the bottom card (or a rider's card, a run's card), floating chat, and
// the sheets the map opens. The entry screens (joining, You, the day picker,
// sharing, the watcher's menu, a day's summary) mount in the marked block.
import { useEffect, useState } from 'preact/hooks';
import { showingLive } from '../derive';
import { map } from '../map/map';
import { highlightTrail, trailAt } from '../map/trails';
import { state, update } from '../store';
import { BottomCard } from './BottomCard';
import { Chat } from './Chat';
import { useStore } from './common';
import { Controls } from './Controls';
import { MapMenu } from './MapMenu';
import { MediaViewer } from './MediaViewer';
import { MomentCard } from './MomentCard';
import { TopRecordCard } from './RecordCards';
import { RiderPeek, RiderSheet } from './RiderSheet';
import { RunsLifts } from './RunsLifts';
import { RidingNow, SaveOffer, usePlayer } from './Timeline';
import { FollowBanner } from './Together';
import { TrailCard } from './TrailCard';
import { NoSignal, TopBar } from './TopBar';
import { TvPick, TvView } from './TvView';
// Entry screens (web entry builder):
import { GroupSheet } from './GroupSheet';
import { EntryScreens } from './EntryScreens';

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
 *  Looking back, a tapped rider's card sits folded above the timeline, so
 *  dragging it follows them; tapped open, it takes the timeline's place. */
function Bottom() {
  const s = useStore();
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => { if (!s.selected) setOpenId(null); }, [s.selected]);
  let body = <BottomCard />;
  let peek = null;
  if (s.panel === 'chat') body = <></>;
  else if (s.selected && s.riders.has(s.selected)) {
    if (!timelineShown()) body = <RiderSheet />;
    else if (openId === s.selected) body = <RiderSheet onFold={() => setOpenId(null)} />;
    else peek = <RiderPeek onOpen={() => setOpenId(s.selected)} />;
  }
  else if (s.panel === 'trail' && s.trail) body = <TrailCard />;
  return <div class={`bottom${s.panel === 'chat' ? ' is-empty' : ''}`}><MomentCard />{peek}{body}</div>;
}

export function App() {
  useEffect(() => {
    // Tapping the map: a run or lift opens its card; empty map closes cards.
    const click = (e: maplibregl.MapMouseEvent) => {
      const t = trailAt(e.point);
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
    const drag = () => state.following && update({ following: false, followIds: [] });
    map.on('click', click);
    map.on('dragstart', drag);
    if (new URLSearchParams(location.search).has('chat')) update({ panel: 'chat' });
    return () => { map.off('click', click); map.off('dragstart', drag); };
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
