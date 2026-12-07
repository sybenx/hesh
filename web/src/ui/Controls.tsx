// Map buttons down the right edge: the map menu, and the compass only while
// the map is turned; Follow me (or Show everyone) and chat. Follow riders
// sits in the timeline (Timeline.tsx), Show every run in the map menu.
import { useEffect, useState } from 'preact/hooks';
import { fitPoints, fitResort, hasTerrain, map } from '../map/map';
import { follow } from '../map/follow';
import { riderNow } from '../replay';
import { isLive, state, update } from '../store';
import { unreadCount } from './Chat';
import { useStore } from './common';
import { IconChat, IconCompass, IconFollow, IconMountain } from './icons';

/** Everyone in view (or the whole mountain when nobody is out). */
export function showEveryone() {
  update({ selected: null, following: false, followIds: [] });
  const pts: [number, number][] = [];
  for (const id of state.riders.keys()) {
    const n = riderNow(id);
    if (n.pos && n.look !== 'stale') pts.push([n.pos.lon, n.pos.lat]);
  }
  if (pts.length) fitPoints(pts);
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
  const unread = unreadCount();
  const chatOpen = s.panel === 'chat';
  return (
    <div class="controls">
      <div class="ctl-group glass">
        <button class={`ctl${s.panel === 'menu' ? ' on' : ''}`} title="Map" aria-label="Map look, offline and runs" aria-expanded={s.panel === 'menu'}
          onClick={() => update({ panel: s.panel === 'menu' ? null : 'menu' })}><IconMountain /></button>
        {bearing !== 0 && (
          <button class="ctl" aria-label="Face north"
            onClick={() => map.easeTo({ bearing: 0, pitch: hasTerrain ? map.getPitch() : 0, duration: 500, freezeElevation: true })}>
            <IconCompass bearing={bearing} />
          </button>
        )}
      </div>
      <div class="ctl-group glass">
        {mePos ? (
          <button class={`ctl${followingMe ? ' on' : ''}`} aria-label="Follow me" aria-pressed={followingMe}
            onClick={() => (followingMe ? update({ following: false, followIds: [] }) : follow([meId!]))}><IconFollow /></button>
        ) : (
          <button class="ctl" aria-label="Show everyone" onClick={showEveryone}><IconFollow /></button>
        )}
        <button class={`ctl${chatOpen ? ' on' : ''}`} aria-label={unread ? `Chat, ${unread} new` : 'Chat'}
          onClick={() => update({ panel: chatOpen ? null : 'chat', selected: null })}>
          <IconChat />
          {unread > 0 && !chatOpen && <span class="badge">{unread > 9 ? '9+' : unread}</span>}
        </button>
      </div>
    </div>
  );
}
