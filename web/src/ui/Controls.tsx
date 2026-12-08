// Map buttons down the right edge: the map menu (Map look), and the compass
// only while the map is turned; Follow me for a rider; Bookmark under it
// while your dot is live on the map. Chat
// lives in the bottom card, Follow riders in the timeline (Timeline.tsx),
// Show every run in the map menu.
import { useEffect, useState } from 'preact/hooks';
import { addBookmark } from '../bookmarks';
import { showingLive } from '../derive';
import { fitPoints, fitResort, hasTerrain, map } from '../map/map';
import { follow } from '../map/follow';
import { riderNow } from '../replay';
import { isLive, state, update } from '../store';
import { useStore } from './common';
import { IconBookmark, IconCompass, IconFollow, IconMountain } from './icons';

/** Everyone in view (or the whole mountain when nobody is out). */
export function showEveryone() {
  update({ selected: null, following: false, followIds: [] });
  const pts: [number, number][] = [];
  for (const id of state.riders.keys()) {
    const n = riderNow(id);
    if (n.pos && n.look !== 'stale') pts.push([n.pos.lon, n.pos.lat]);
  }
  // Room around them for the dots' name labels.
  if (pts.length) fitPoints(pts, 60);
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
  return (
    <>
      <div class={`controls${s.panel === 'chat' ? ' is-hidden' : ''}`}>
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
        {meId && (
          <div class="ctl-group glass">
            {mePos ? (
              <button class={`ctl${followingMe ? ' on' : ''}`} aria-label="Follow me" aria-pressed={followingMe}
                onClick={() => (followingMe ? update({ following: false, followIds: [] }) : follow([meId!]))}><IconFollow /></button>
            ) : (
              <button class="ctl" aria-label="Show everyone" onClick={showEveryone}><IconFollow /></button>
            )}
          </div>
        )}
        <BookmarkButton />
      </div>
    </>
  );
}
