// Together: "Following Maya and Sam" under the top bar while the map follows
// a group (or one rider), with a way to stop.
import { stopFollowing } from '../map/follow';
import { listNames } from '../map/riders';
import { Avatar, useStore } from './common';
import { IconClose, IconFollow } from './icons';

export function FollowBanner() {
  const s = useStore();
  // The highlights card already says who is playing.
  if (!s.following || !s.followIds.length || s.selected || s.highlights) return null;
  const riders = s.followIds.map((id) => s.riders.get(id)).filter((r) => !!r);
  if (!riders.length) return null;
  const meId = s.me?.rider.id;
  const names = riders.map((r) => (r.id === meId ? 'you' : r.name));
  const text = names.length === 1 && names[0] === 'you' ? 'Following you' : `Following ${listNames(names)}`;
  return (
    <div class="follow-banner glass" role="status">
      <span class="faces">{riders.slice(0, 4).map((r) => <span key={r.id} class="face"><Avatar r={r} size={26} /></span>)}</span>
      <span class="follow-text"><IconFollow size={16} />{text}</span>
      <button class="icon-btn small" aria-label="Stop following" onClick={stopFollowing}><IconClose size={15} /></button>
    </div>
  );
}
