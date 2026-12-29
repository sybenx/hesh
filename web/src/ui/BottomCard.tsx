// The card across the bottom of the map: the timeline over the rider strip.
// The strip is always there, live or looking back, signed in or watching:
// new things never take its place (chat is a map button, Your day is your
// picture in the top bar). Inside the app, "At <ski area>?", Start skiing,
// Waiting or Stopped sit over it while the map shows today live; before any
// trip, a word and a resort to look around.
import { goLive } from '../live';
import { cachePackage, canSaveOffline, pkgKey } from '../offline';
import { isToday } from '../skiDays';
import { isLive, state } from '../store';
import { useStore } from './common';
import { HighlightsCard } from './Highlights';
import { IconDownload } from './icons';
import { AutoStoppedCard, recordingBottom, SkiAreaCard, StartCard, WaitingCard } from './RecordCards';
import { RiderStrip } from './RiderStrip';
import { Timeline, TimelineMini } from './Timeline';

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
  // The morning of a ski day: how far along everyone is shows here too.
  const today = !s.trips.some((t) => t.status === 'current') && s.skiDays.some((d) => d.resort_id === s.lookResort && isToday(d));
  if (today) return <section class="card glass" aria-label="Riders"><RiderStrip /></section>;
  // Nothing to offer: the map alone.
  if (!s.trips.some((t) => t.status === 'current') && (!s.pkg || s.pkg.resort.id !== s.lookResort || !canSaveOffline() || s.savedPackages.has(pkgKey(s.pkg)))) return null;
  const cur = s.trips.find((t) => t.status === 'current');
  return (
    <section class="card glass empty" aria-label="Looking around">
      <div class="empty-body">
        <SaveMapButton />
        {cur && <button class="btn wide primary" onClick={goLive}>Go live</button>}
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
      </section>
    );
  }
  if (s.phase === 'no-trip') return <EmptyCard />;
  if (s.phase === 'ready' && !s.trip && s.lookResort) return <LookCard />;
  if (s.mountains && !s.riders.size) return null;
  if (s.phase !== 'ready' || !s.date) return <div class="card glass"><RiderStrip /></div>;
  const showLive = isLive() && s.date === s.today;
  return (
    <section class={`card glass${showLive ? ' is-live' : ' is-back'}`} aria-label={showLive ? 'Live' : 'Replay'}>
      <Timeline rows={!showLive} />
      <RiderStrip />
    </section>
  );
}
