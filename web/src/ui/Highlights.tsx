// The card in place of the timeline while the day's highlights play: what is
// playing, an X back to the map, Play on a TV, and a couple of earlier
// days. Done: Watch again, and one line for each person.
import { earlierDays, openDay, seeWholeMap, watchAgain, type Highlight } from '../highlights';
import { state } from '../store';
import { bestBits } from './bestBits';
import { rankingFor } from './compareData';
import { IconClose, IconTv } from './icons';
import { playOnTv } from './TvView';
import { dayName } from '../time';
import { Avatar, useStore } from './common';
import { fmt } from './format';

/** "Ben", "Ben and DUNK", "Ben, DUNK and Sam" (you are "You"). */
function names(ids: string[]): string {
  const me = state.me?.rider.id;
  const n = ids.map((id) => (id === me ? 'You' : state.riders.get(id)?.name ?? '')).filter(Boolean);
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

/** "Ben · Bear Tree · 1,695 ft drop", or "Ben and DUNK · Christmas" when together. */
function lineOf(h: Highlight): string {
  const parts = [names(h.riders)];
  if (h.name) parts.push(h.name);
  if (h.riders.length === 1 || !h.name) parts.push(`${fmt.height(h.drop)} drop`);
  return parts.join(' · ');
}

function titleOf(date: string, today: string | null): string {
  if (date === today) return "Today's highlights";
  const name = dayName(date, today, 'long');
  return name === 'Yesterday' ? "Yesterday's highlights" : `Highlights from ${name}`;
}

/** Done: one line for each person, their best bit of the day. */
function TheGroup() {
  const s = state;
  const me = s.me?.rider.id;
  const ids = [...s.stats.values()].filter((st) => st.run_count > 0 && s.riders.has(st.rider_id)).map((st) => st.rider_id);
  if (!ids.length) return null;
  ids.sort((a, b) => (a === me ? -1 : b === me ? 1 : (s.riders.get(a)?.name ?? '').localeCompare(s.riders.get(b)?.name ?? '')));
  const bits = bestBits(ids, rankingFor());
  return (
    <div class="hl-group">
      <h3 class="hl-label">The group</h3>
      <ol>
        {ids.map((id) => {
          const r = s.riders.get(id)!;
          return (
            <li key={id}>
              <Avatar r={r} size={34} />
              <span><b>{id === me ? 'You' : r.name}</b>{bits.get(id) && <small>{bits.get(id)}</small>}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function HighlightsCard() {
  const s = useStore();
  const h = s.highlights!;
  const cur = h.done ? null : h.list[h.i];
  const days = earlierDays(2);
  const tv = playOnTv;
  return (
    <section class={`card glass hl-card${h.done ? ' is-done' : ''}`} aria-label="Highlights">
      <div class="hl-body">
        <div class="hl-head">
          <h2 class="hl-title">{titleOf(h.date, s.today)}</h2>
          {cur && h.list.length > 1 && <small class="hl-count">{h.i + 1} of {h.list.length}</small>}
          <button class="icon-btn" aria-label="Close" onClick={seeWholeMap}><IconClose size={18} /></button>
        </div>
        {cur && (
          <p class="hl-now" aria-live="polite">
            <span class="hl-avs" aria-hidden="true">
              {cur.riders.map((id) => { const r = s.riders.get(id); return r ? <Avatar key={id} r={r} size={22} /> : null; })}
            </span>
            <span class="hl-line">{lineOf(cur)}</span>
          </p>
        )}
        <div class="hl-actions">
          {h.done && <button class="btn primary" onClick={watchAgain}>Watch again</button>}
          {h.done
            ? <button class="btn hl-tv-only" aria-label="Play on a TV" onClick={tv}><IconTv /></button>
            : <button class="btn" onClick={tv}><IconTv /> Play on a TV</button>}
        </div>
        {h.done && <TheGroup />}
      </div>
      {days.length > 0 && (
        <div class="hl-days">
          <h3 class="hl-label">Other days</h3>
          {days.map(({ trip, date }) => (
            <button type="button" key={trip.id + date} class="hl-day" onClick={() => openDay(trip, date)}>
              <span>{dayName(date, s.today)}</span>
              <small>{trip.resort.name}</small>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
