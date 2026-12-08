// A run or lift tapped on the map (TrailCard): open or closed, the lift that
// gets you there, and who in the group rode it today.
import { groupOn, placeOf, showingLive } from '../derive';
import { liftStatusOf, runStatusOf } from '../map/status';
import { DIFFICULTY_COLOR } from '../map/style';
import { highlightTrail, liftToTop } from '../map/trails';
import { state, update } from '../store';
import { addDays, dtf } from '../time';
import { Avatar, useStore } from './common';
import { fmt } from './format';
import { IconClose, IconLift } from './icons';
import { liftWord } from './RunsLifts';

/** A run's difficulty in the words skiers use, the same everywhere: green, blue, black, double black. */
export const DIFF_WORD: Record<string, string> = {
  novice: 'Green', easy: 'Green', intermediate: 'Blue', advanced: 'Black',
  expert: 'Double black', freeride: 'Off-piste', extreme: 'Extreme',
};

/** The trail mark: circle, square or diamond in the run's color. */
/** "today", "yesterday", "on Saturday" (this past week), else "on Sat, Dec 6": the day the card is about. */
function groupDay(date: string | null, today: string | null): string {
  if (!date || date === today) return 'today';
  if (today && date === addDays(today, -1)) return 'yesterday';
  const recent = !!today && date >= addDays(today, -6) && date < today;
  return 'on ' + dtf(undefined, recent ? { weekday: 'long', timeZone: 'UTC' } : { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
    .format(Date.parse(date + 'T12:00:00Z'));
}

export function DiffMark({ d }: { d: string | null | undefined }) {
  const c = (d && DIFFICULTY_COLOR[d]) || '#8a929e';
  const shape = d === 'intermediate' || d === 'freeride' ? 'sq' : d === 'advanced' || d === 'expert' || d === 'extreme' ? 'dia' : 'dot';
  return <i class={`diff diff-${shape}${d === 'expert' || d === 'extreme' ? ' double' : ''}`} style={{ '--c': c } as never} title={d ? DIFF_WORD[d] ?? d : 'Run'} />;
}

export function closeTrail() {
  highlightTrail(null);
  update({ trail: null, panel: state.panel === 'trail' ? null : state.panel });
}

export function TrailCard() {
  const s = useStore();
  const t = s.trail;
  if (s.panel !== 'trail' || !t) return null;
  const isRun = t.kind === 'run';
  const run = isRun ? runStatusOf(t.osmId) : null;
  const lst = !isRun ? liftStatusOf(t.osmId) : null;
  const pill = isRun
    ? run && { text: run.open ? (run.groomed ? 'Open · groomed' : 'Open') : 'Closed', cls: run.open ? 'st-open' : 'st-closed' }
    : lst && liftWord(lst);
  const lift = isRun ? liftToTop(t) : null;
  const liftPill = lift?.status ? liftWord(lift.status) : null;
  const live = showingLive();
  const who = groupOn(t.osmId, t.name, t.kind);
  // Someone on it right now counts too, even before their run is processed.
  if (live) {
    for (const id of s.riders.keys()) {
      const p = placeOf(id);
      if (p && p.kind === t.kind && p.name === t.name && !who.some((w) => w.riderId === id)) who.unshift({ riderId: id, times: 0, last: 0 });
    }
  }
  const meId = s.me?.rider.id;
  return (
    <section class="card glass trail-card" aria-label={t.name}>
      <div class="trail-head">
        <span class="trail-mark">{isRun ? <DiffMark d={t.difficulty} /> : <IconLift size={20} />}</span>
        <div class="grow-col">
          <h2>{t.name}</h2>
          <small>{isRun ? (t.difficulty && DIFF_WORD[t.difficulty] ? `${DIFF_WORD[t.difficulty]} run` : 'Run') : 'Lift'}</small>
        </div>
        {pill && <span class={`st big ${pill.cls}`}>{pill.text}</span>}
        <button class="icon-btn" aria-label="Close" onClick={closeTrail}><IconClose size={18} /></button>
      </div>
      {lift && (
        <div class="trail-lift">
          <span class="seg-ico"><IconLift size={18} /></span>
          <span class="grow">Get there on <b>{lift.name}</b></span>
          {liftPill && <span class={`st ${liftPill.cls}`}>{liftPill.text}</span>}
        </div>
      )}
      {who.length > 0 && (
        <div>
          <h3 class="label">Your group {groupDay(s.date, s.today)}</h3>
          <div class="trail-who">
            {who.map((w) => {
              const r = s.riders.get(w.riderId);
              if (!r) return null;
              const onIt = live && (() => { const p = placeOf(w.riderId); return !!p && p.kind === t.kind && p.name === t.name; })();
              return (
                <div key={w.riderId} class="trail-who-row">
                  <Avatar r={r} size={26} />
                  <span class="grow">{r.id === meId ? 'You' : r.name}</span>
                  <span class="num muted">{onIt ? 'Now' : w.times === 1 ? `Once · ${fmt.clock(w.last)}` : `${w.times} times · last ${fmt.clock(w.last)}`}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      <button class="btn wide" onClick={() => update({ panel: 'status' })}><IconLift size={18} /> All runs and lifts</button>
    </section>
  );
}
