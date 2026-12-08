// Watching: a shared link opens the live map with nothing to join. The top
// bar ends with, for a watcher, a More button whose menu has Join (the join
// screens, which also offer signing in with a phone that joined, and the
// app) and Share the map. A rider sees their avatar (You) there instead;
// You has Share.
import { update } from '../store';
import { Avatar, useEscape, useStore } from './common';
import { IcMore, IcPeople, IcShare } from './entryParts';
import './entry.css';

/** The end of the top bar: You or More. MERGE: TopBar.tsx renders this. */
export function TopBarActions() {
  const s = useStore();
  return s.me ? (
    <button type="button" class="en-me" aria-label={`You (${s.me.rider.name})`} onClick={() => update({ panel: 'you' })}>
      <Avatar r={s.me.rider} size={30} />
    </button>
  ) : (
    <button type="button" class={`en-round${s.panel === 'watch-menu' ? ' on' : ''}`} aria-label="More" aria-haspopup="menu"
      aria-expanded={s.panel === 'watch-menu'} onClick={() => update({ panel: s.panel === 'watch-menu' ? null : 'watch-menu' })}>
      <IcMore />
    </button>
  );
}

export function WatchMenu() {
  const s = useStore();
  const open = s.panel === 'watch-menu';
  const close = () => update({ panel: null });
  useEscape(close, open);
  if (!open) return null;
  return (
    <>
      <div class="en-scrim light" onClick={close} />
      <div class="en-menu glass" role="menu" aria-label="More">
        <button type="button" role="menuitem" class="en-menu-item" onClick={() => update({ panel: 'join' })}>
          <IcPeople /><span><b>Join</b><small>Skiing with them? Show up on the map too</small></span>
        </button>
        <button type="button" role="menuitem" class="en-menu-item" onClick={() => update({ panel: 'invite' })}>
          <IcShare /><span><b>Share the map</b></span>
        </button>
      </div>
    </>
  );
}
