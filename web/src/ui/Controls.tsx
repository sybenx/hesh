// Map buttons down the right edge: the map menu (Map look), and the compass
// only while the map is turned; then Follow me (or Show everyone), Keep
// skiers in view, Photos (Photos.tsx) and Chat with how many messages are new, always in the same
// place; Bookmark under them while your dot is live on the map. Show every
// run is in the map menu. Nothing here goes in the bottom card: that is the
// timeline and the rider strip (BottomCard.tsx).
import { useEffect, useState } from 'preact/hooks';
import { addBookmark } from '../bookmarks';
import { showingLive } from '../derive';
import { fitPoints, fitResort, hasTerrain, map } from '../map/map';
import { follow, setAutoCamera } from '../map/follow';
import { riderNow } from '../replay';
import { isLive, state, update } from '../store';
import { unreadCount } from './Chat';
import { onRoad } from '../map/roads';
import { useStore } from './common';
import { IconBookmark, IconChat, IconCompass, IconFollow, IconMountain, IconPeople, IconPhotos } from './icons';

/** Everyone in view (or the whole mountain when nobody is out). */
export function showEveryone() {
  update({ selected: null, following: false, followIds: [] });
  const pts: [number, number][] = [];
  const road: [number, number][] = [];
  for (const id of state.riders.keys()) {
    const n = riderNow(id);
    if (n.pos && n.look !== 'stale') (onRoad(id) ? road : pts).push([n.pos.lon, n.pos.lat]);
  }
  // Room around them for the dots' name labels.
  if (pts.length) fitPoints(pts, 60);
  // Nobody at the mountain: whoever is on the road.
  else if (road.length) fitPoints(road, 60, 9.6);
  else fitResort();
}

/** Follow riders: offered while someone is out (or rewatching), and always once it is on, so it can be turned off. */
export function showFollowRiders(on: boolean): boolean {
  if (on) return true;
  if (!state.riders.size) return false;
  if (!(isLive() && state.date === state.today)) return state.tracks.size > 0;
  for (const id of state.riders.keys()) if (riderNow(id).look === 'riding') return true;
  return false;
}

/** Bookmark this moment: a pin drops on your dot. In the column of map buttons, the same size. */
function BookmarkButton() {
  const s = useStore();
  const [just, setJust] = useState(false);
  useEffect(() => {
    if (!just) return;
    const t = setTimeout(() => setJust(false), 1400);
    return () => clearTimeout(t);
  }, [just]);
  const me = s.me?.rider;
  if (!me || !showingLive() || s.panel === 'chat' || s.selected || s.panel === 'trail' || s.highlights) return null;
  if (!riderNow(me.id).pos) return null;
  return (
    <div class="ctl-group glass">
      <button type="button" class={`ctl bm-ctl${just ? ' is-just' : ''}`} style={{ '--c': me.color } as never} aria-label="Bookmark this spot"
        onClick={() => { if (addBookmark()) setJust(true); }}>
        <IconBookmark size={22} fill={just} />
      </button>
    </div>
  );
}

/** Keep skiers in view was on while live during this visit. */
let keptLive = false;

export function Controls() {
  const s = useStore();
  // The compass turns with the map: redrawn only when it turns a whole degree,
  // not on every frame of a turn.
  const [bearing, setBearing] = useState(() => Math.round(map.getBearing()));
  useEffect(() => {
    const on = () => setBearing(Math.round(map.getBearing()));
    map.on('rotate', on);
    return () => { map.off('rotate', on); };
  }, []);
  const meId = s.me?.rider.id;
  const mePos = meId ? riderNow(meId).pos : null;
  const followingMe = !!meId && s.following && s.followIds.length === 1 && s.followIds[0] === meId;
  const live = isLive() && s.date === s.today;
  // One rider followed by choice (the chip at the top names them, its X ends it):
  // Keep skiers in view waits till then. Live, a rider has Follow me; Keep
  // skiers in view is for people watching (and stays while it's on).
  const chosen = s.following && !s.followAuto && s.followIds.length > 0;
  // Turned on live, it keeps its place once turned off, until the map is next
  // opened: otherwise Chat slides up under the finger and a second tap opens it.
  if (live && s.autoCamera) keptLive = true;
  const stays = live && keptLive;
  const keepInView = showFollowRiders(s.autoCamera || stays) && !!s.pkg && !(s.highlights && !s.highlights.done) && !chosen && !(live && s.me && !s.autoCamera && !stays);
  const unread = unreadCount();
  return (
    <>
      <div class={`controls${s.panel === 'chat' ? ' is-hidden' : ''}`}>
        <div class="ctl-group glass">
          <button class={`ctl${s.panel === 'menu' ? ' on' : ''}`} title="Map" aria-label="Map look, offline and runs" aria-expanded={s.panel === 'menu'}
            onClick={() => update({ panel: s.panel === 'menu' ? null : 'menu' })}><IconMountain /></button>
          {bearing !== 0 && !s.mountains && (
            <button class="ctl" aria-label="Face north"
              onClick={() => map.easeTo({ bearing: 0, pitch: hasTerrain ? map.getPitch() : 0, duration: 500, freezeElevation: true })}>
              <IconCompass bearing={bearing} />
            </button>
          )}
        </div>
        <div class="ctl-group glass">
          {meId && !s.mountains && (mePos ? (
            <button class={`ctl${followingMe ? ' on' : ''}`} aria-label="Follow me" aria-pressed={followingMe}
              onClick={() => (followingMe ? update({ following: false, followIds: [] }) : follow([meId!]))}><IconFollow /></button>
          ) : (
            <button class="ctl" aria-label="Show everyone" onClick={showEveryone}><IconFollow /></button>
          ))}
          {keepInView && !s.mountains && (
            <button class={`ctl${s.autoCamera ? ' on' : ''}`} aria-label="Keep skiers in view" aria-pressed={s.autoCamera}
              onClick={() => setAutoCamera(!s.autoCamera)}><IconPeople /></button>
          )}
          <button class="ctl" aria-label="Photos" onClick={() => update({ panel: 'photos' })}><IconPhotos /></button>
          <button class="ctl" aria-label={unread ? `Chat, ${unread} new` : 'Chat'}
            onClick={() => update({ panel: 'chat', selected: null })}>
            <IconChat />
            {unread > 0 && <span class="badge">{unread > 9 ? '9+' : unread}</span>}
          </button>
        </div>
        <BookmarkButton />
      </div>
    </>
  );
}
