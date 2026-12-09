// A moment card (contract 0.9.8): something worth watching just happened,
// "DUNK · Big air" over "1.2 seconds in the air on Christmas", with Watch. One at a
// time, over the bottom card, only while watching today live; it goes on its
// own after a few seconds (live.ts).
import type { Moment } from '../api';
import { watchMoment } from '../live';
import { isLive, state } from '../store';
import { Avatar, useStore } from './common';
import { fmt } from './format';
import { IconPlay } from './icons';
import type { StripMark } from './Everyone';

/** "Ben", "Ben and DUNK", "Ben, DUNK and Sam" (you are "You"). */
function names(ids: string[]): string {
  const me = state.me?.rider.id;
  const n = ids.map((id) => (id === me ? 'You' : state.riders.get(id)?.name ?? '')).filter(Boolean);
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

const FIRST: Record<string, string> = {
  intermediate: 'First blue run ever', advanced: 'First black run ever', expert: 'First double black ever', freeride: 'First off-piste run ever',
};

/** What happened, and the line under it. Null for a kind this page doesn't know. */
export function momentText(m: Moment): { what: string; line: string | null } | null {
  const v = m.value ?? 0;
  const on = m.place ? ` on the ${m.place} run` : '';
  switch (m.kind) {
    case 'air':
      return { what: 'Big air', line: `${(v / 1000).toFixed(1)} seconds in the air${on}` };
    case 'top_speed':
      // The rider's own best so far today.
      return { what: 'Fastest today', line: `${fmt.speed(v)}${on}` };
    case 'first':
      // A first we can't name plainly (an extreme run) gets no card.
      return FIRST[m.what ?? ''] ? { what: FIRST[m.what ?? ''], line: m.place } : null;
    case 'made_it_down':
      // A learner's long, careful run.
      return { what: 'Top to bottom', line: m.place ? `${m.place}, ${fmt.height(v)}` : fmt.height(v) };
    case 'wreck':
      // Never a card (the motion files arrive hours later); the map's pins and marks use it.
      return { what: 'Wreck', line: m.place ? `On ${m.place}` : null };
    case 'met_up':
      return { what: 'Met up', line: m.place ? `Near ${m.place}` : null };
    case 'milestone':
      if (m.what === 'vertical') return { what: `${fmt.height(v)} downhill today`, line: null };
      if (m.what === 'runs') return { what: `${v} runs today`, line: null };
      if (m.what === 'days') return { what: `${v} days on the snow`, line: null };
      return null;
    default:
      return null;
  }
}

/** The day's card-worthy moments as marks on each of their riders' timeline rows. */
export function momentMarks(): StripMark[] {
  const out: StripMark[] = [];
  for (const m of state.moments) {
    const text = m.feed ? momentText(m) : null;
    if (!text) continue;
    for (const id of m.rider_ids) out.push({ key: `${m.id}:${id}`, riderId: id, t: m.t, label: text.line ? `${text.what}, ${text.line}` : text.what });
  }
  return out;
}

export function MomentCard() {
  const s = useStore();
  const m = s.momentCard;
  // Only over the live map, with nothing else open.
  if (!m || !isLive() || s.date !== s.today || s.panel || s.selected || s.highlights) return null;
  const text = momentText(m);
  const who = names(m.rider_ids);
  if (!text || !who) return null;
  return (
    <section class="card glass moment-card" aria-live="polite" aria-label="Just now">
      <span class="moment-avs" aria-hidden="true">
        {m.rider_ids.slice(0, 3).map((id) => { const r = s.riders.get(id); return r ? <Avatar key={id} r={r} size={m.rider_ids.length > 1 ? 36 : 44} /> : null; })}
      </span>
      <div class="moment-text">
        <b>{who} · {text.what}</b>
        {text.line && <small>{text.line}</small>}
      </div>
      <button type="button" class="btn primary moment-watch" onClick={() => watchMoment(m)}><IconPlay /> Watch</button>
    </section>
  );
}
