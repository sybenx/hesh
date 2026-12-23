// Together: "Keeping Maya and Sam in view" under the top bar while the map follows
// a group (or one rider), "Keeping everyone skiing in view" with Keep skiers in
// view on, with a way to stop.
import { useEffect, useState } from 'preact/hooks';
import { stopFollowing } from '../map/follow';
import { farFromResort, fitResort, map } from '../map/map';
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
  // Keep skiers in view with three or more out: how many, not a long list of names.
  const all = s.followAuto && s.autoCamera && !s.tv && names.length >= 3;
  const text = all ? 'Keeping everyone skiing in view' : `Keeping ${listNames(names)} in view`;
  return (
    <div class="follow-banner glass" role="status">
      <span class="follow-text">{text}</span>
      <button class="icon-btn small" aria-label="Stop moving the map" onClick={stopFollowing}><IconClose size={15} /></button>
    </div>
  );
}

/** Out on the drive home with no card open: the way back. */
export function BackToMountain() {
  const s = useStore();
  const [far, setFar] = useState(false);
  useEffect(() => {
    const on = () => setFar(farFromResort());
    map.on('moveend', on);
    return () => { map.off('moveend', on); };
  }, []);
  if (!far || s.mountains || !s.pkg || s.selected || s.panel || s.following) return null;
  return <button type="button" class="banner glass to-mountain" onClick={() => fitResort()}>Back to the mountain</button>;
}
