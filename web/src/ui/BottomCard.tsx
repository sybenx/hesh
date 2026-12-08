// The card across the bottom of the map. Usually the timeline over the rider
// strip; inside the app, "At <ski area>?", Start skiing, Waiting or Stopped instead while the
// map shows today live; before any trip, a word and a resort to look around.
import { goLive } from '../live';
import { cachePackage, canSaveOffline, pkgKey } from '../offline';
import { isLive, state } from '../store';
import { useStore } from './common';
import { HighlightsCard } from './Highlights';
import { IconDownload } from './icons';
import { AutoStoppedCard, recordingBottom, SkiAreaCard, StartCard, WaitingCard } from './RecordCards';
import { RiderStrip } from './RiderStrip';
import { ChatRow } from './Chat';
import { ReplayActions, Timeline, TimelineMini } from './Timeline';

function SaveMapButton() {
  const s = state;
  const pkg = s.pkg && s.pkg.resort.id === s.lookResort ? s.pkg : null;
  if (!pkg || !canSaveOffline()) return null;
  const saved = s.savedPackages.has(pkgKey(pkg));
  const saving = s.saving === pkgKey(pkg);
  return (
    <button class={`btn wide save-offline${saved ? ' done' : ''}`} disabled={saved || saving} onClick={() => void cachePackage(pkg)}>
      {!saving && <IconDownload size={18} />} {saved ? 'Map saved for no signal' : saving ? 'Saving the map for no signal' : 'Save the map for no signal'}
    </button>
  );
}

/** Looking at another resort while trips exist: its map, saving it, and the way back. */
function LookCard() {
  const s = state;
  const r = s.resorts.find((x) => x.id === s.lookResort);
  const cur = s.trips.find((t) => t.status === 'current');
  const back = cur ?? s.trips[0];
  return (
    <section class="card glass empty" aria-label="Looking around">
      <div class="empty-body">
        <p class="empty-text"><b>{r?.name ?? 'Looking around'}.</b> Just looking around. Riding here starts a trip on its own.</p>
        <SaveMapButton />
        {back && (
          <button class={`btn wide${cur ? ' primary' : ''}`} onClick={goLive}>
            {cur ? 'Go live' : `Back to ${back.resort.name}`}
          </button>
        )}
      </div>
    </section>
  );
}

/** No trips yet: the last mountain looked at (others are in the picker under its name), and saving it for no signal. */
function EmptyCard() {
  return (
    <section class="card glass empty" aria-label="Nobody out yet">
      <div class="empty-body">
        <p class="empty-text"><b>Nobody has been out yet.</b> When someone starts skiing, they show up here.</p>
        <SaveMapButton />
      </div>
    </section>
  );
}

export function BottomCard() {
  const s = useStore();
  // The day's highlights: their own card in place of the timeline.
  if (s.highlights && s.highlights.date === s.date && s.phase === 'ready') return <HighlightsCard />;
  const live = isLive() && (!s.date || s.date === s.today);
  const rec = live ? recordingBottom() : null;
  if (rec) {
    return (
      <section class="card glass rec-card" aria-label="Recording">
        <div class="rec-top">
          {rec === 'here' ? <SkiAreaCard /> : rec === 'start' ? <StartCard /> : rec === 'waiting' ? <WaitingCard /> : <AutoStoppedCard />}
        </div>
        <TimelineMini />
        <RiderStrip />
        <ChatRow />
      </section>
    );
  }
  if (s.phase === 'no-trip') return <EmptyCard />;
  if (s.phase === 'ready' && !s.trip && s.lookResort) return <LookCard />;
  if (s.phase !== 'ready' || !s.date) return <div class="card glass"><RiderStrip /></div>;
  const today = s.date === s.today;
  const showLive = isLive() && today;
  // Looking back: the day so far and its photos instead of the live speeds.
  const replayActions = !showLive && (!!s.me || (s.media.size > 0 && !!s.mediaZipUrl));
  return (
    <section class={`card glass${showLive ? ' is-live' : ' is-back'}`} aria-label={showLive ? 'Live' : 'Replay'}>
      <Timeline rows={!showLive} />
      {replayActions ? <ReplayActions /> : <RiderStrip />}
      {showLive && <ChatRow />}
    </section>
  );
}
