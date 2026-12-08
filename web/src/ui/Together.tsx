// Together: "Keeping Maya and Sam in view" under the top bar while the map follows
// a group (or one rider), with a way to stop.
import { stopFollowing } from '../map/follow';
import { listNames } from '../map/riders';
import { useStore } from './common';
import { IconClose } from './icons';

export function FollowBanner() {
  const s = useStore();
  // The highlights card already says who is playing.
  // Nor while the history is open: the map moving with the time is what sliding it means.
  if (!s.following || !s.followIds.length || s.selected || s.highlights || s.history) return null;
  const riders = s.followIds.map((id) => s.riders.get(id)).filter((r) => !!r);
  if (!riders.length) return null;
  const meId = s.me?.rider.id;
  const names = riders.map((r) => (r.id === meId ? 'you' : r.name));
  const text = `Keeping ${listNames(names)} in view`;
  return (
    <div class="follow-banner glass" role="status">
      <span class="follow-text">{text}</span>
      <button class="icon-btn small" aria-label="Stop moving the map" onClick={stopFollowing}><IconClose size={15} /></button>
    </div>
  );
}
