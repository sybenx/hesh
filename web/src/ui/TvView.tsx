// The TV view's picture on top of the map (tv.ts drives it): a lower third
// for who is on screen, or the moment that just happened, with one big
// number; everyone's whereabouts along the bottom; the Replay frame around an
// instant replay; "Done for the day" when the highlights finish; and Leave TV
// view after a tap or a mouse move.
import { useEffect, useState } from 'preact/hooks';
import type { Moment } from '../api';
import { placeOf, showingLive } from '../derive';
import { riderNow } from '../replay';
import { state, viewT } from '../store';
import { fullScreen, leaveTv } from '../tv';
import { bestBits } from './bestBits';
import { useStore } from './common';
import { rankingFor } from './compareData';
import { fmt, statusLine } from './format';
import { momentText } from './MomentCard';

const nameOf = (id: string) => state.riders.get(id)?.name ?? '';
const colorOf = (id: string) => state.riders.get(id)?.color ?? '#8a929e';

/** "Ben", "Ben and DUNK", "Ben, DUNK and Sam". */
function names(ids: string[]): string {
  const n = ids.map(nameOf).filter(Boolean);
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

/** "31 mph" as a big number and its unit. */
function split(text: string): { n: string; unit: string } {
  const m = /^([\d.,]+)\s*(.*)$/.exec(text);
  return m ? { n: m[1], unit: m[2] } : { n: text, unit: '' };
}

type Third = { ids: string[]; title: string; big: { n: string; unit: string } | null };

/** How long a moment's graphic stays up after it happens (track ms). */
const MOMENT_SHOWN_MS = 9_000;

/** The moment to put up at time T: the instant replay's own, else one that just happened to anyone on screen. */
function momentAt(T: number, onScreen: string[]): Moment | null {
  const h = state.highlights;
  if (h?.moment) return h.moment;
  let best: Moment | null = null;
  for (const m of state.moments) {
    const until = m.kind === 'waiting' ? m.end : m.t + MOMENT_SHOWN_MS;
    if (T < (m.kind === 'waiting' ? m.t : m.t - 1000) || T > until) continue;
    if (m.kind === 'together') continue;
    if (onScreen.length && !m.rider_ids.some((id) => onScreen.includes(id))) continue;
    if (!best || m.t > best.t) best = m;
  }
  return best;
}

function momentThird(m: Moment, T: number): Third | null {
  const who = names(m.rider_ids);
  if (!who) return null;
  if (m.kind === 'waiting' && m.rider_ids.length >= 2) {
    const min = Math.max(1, Math.round((Math.min(T, m.end) - m.t) / 60_000));
    // Live it's still going on; in a replay or the highlights it's over.
    const now = showingLive() && !state.highlights && T < m.end;
    return { ids: m.rider_ids.slice(0, 1), title: `${nameOf(m.rider_ids[0])} ${now ? 'is waiting' : 'waited'} for ${names(m.rider_ids.slice(1))}`, big: { n: String(min), unit: 'min' } };
  }
  const text = momentText(m);
  if (!text) return null;
  const v = m.value ?? 0;
  const on = m.place ? ` on the ${m.place} run` : '';
  switch (m.kind) {
    case 'air':
      return { ids: m.rider_ids, title: `${who} · Big air${on}`, big: { n: (v / 1000).toFixed(1), unit: 'seconds' } };
    case 'top_speed':
      return { ids: m.rider_ids, title: `${who} · Fastest today${on}`, big: split(fmt.speed(v)) };
    case 'made_it_down':
      // A learner's long, careful run.
      return { ids: m.rider_ids, title: `${who} · Top to bottom${m.place ? ` · ${m.place}` : ''}`, big: split(fmt.height(v)) };
    default:
      // Firsts, met up and milestones read as they do on the phone's card.
      return { ids: m.rider_ids, title: `${who} · ${text.what}${text.line ? ` · ${text.line}` : ''}`, big: null };
  }
}

/** Who the camera is on: their names, where, and how fast when it's one rider on a run. */
function riderThird(ids: string[]): Third | null {
  if (!ids.length) return null;
  const place = placeOf(ids[0]);
  const title = place ? `${names(ids)} · ${place.name}` : names(ids);
  if (!title) return null;
  let big: Third['big'] = null;
  if (ids.length === 1 && place?.kind === 'run') {
    const n = riderNow(ids[0]);
    if (n.look === 'riding' && (n.spd ?? 0) >= 2) big = split(fmt.speed(n.spd));
  }
  return { ids, title, big };
}

function LowerThird({ t }: { t: Third }) {
  return (
    <div class="tv-third">
      {t.ids.slice(0, 3).map((id) => <i key={id} class="tv-stripe" style={{ background: colorOf(id) }} />)}
      <div class="tv-name">{t.title}</div>
      {t.big && (
        <div class="tv-num" style={{ background: colorOf(t.ids[0]) }}>
          {t.big.n}{t.big.unit && <small>{t.big.unit}</small>}
        </div>
      )}
    </div>
  );
}

/** Everyone else out today along the bottom: color, name, where they are. */
function RiderBar({ skip }: { skip: string[] }) {
  const live = showingLive();
  const ids = [...state.riders.keys()].filter((id) => !skip.includes(id) && (state.tracks.has(id) || state.lastSeen.has(id)));
  if (!ids.length) return null;
  return (
    <div class="tv-bar">
      {ids.map((id) => {
        const now = riderNow(id);
        const where = now.look === 'riding' ? placeOf(id, now)?.name ?? statusLine(now, live) : statusLine(now, live);
        return <div key={id} class="tv-seg"><b style={{ background: colorOf(id) }} />{nameOf(id)}<span>{where}</span></div>;
      })}
    </div>
  );
}

/** When the highlights are over: the day in a line and one number each. */
function EndCard() {
  const ids = [...state.stats.values()].filter((st) => st.run_count > 0).map((st) => st.rider_id).filter((id) => state.riders.has(id));
  if (!ids.length) return null;
  // Side by side only for riders who said yes to comparing (bestBits keeps that rule).
  const bits = bestBits(ids, rankingFor());
  let together = 0;
  for (const m of state.moments) if (m.kind === 'together') together = Math.max(together, m.value ?? 0);
  const runs = [...state.stats.values()].reduce((a, st) => a + st.run_count, 0);
  const sub = together >= 2 ? `${together} runs together` : `${runs} ${runs === 1 ? 'run' : 'runs'}${ids.length > 1 ? ' in all' : ''}`;
  return (
    <div class="tv-end">
      <div class="tv-end-title">Done for the day</div>
      <div class="tv-end-sub">{sub}</div>
      <div class="tv-end-rows">
        {ids.slice(0, 4).map((id) => {
          const bit = bits.get(id);
          const [label, value] = bit && bit.includes(': ') ? bit.split(': ', 2) : [bit ?? '', ''];
          return (
            <div key={id} class="tv-end-row">
              <i style={{ background: colorOf(id) }} />
              <div class="tv-end-who"><b>{nameOf(id)}</b><small>{label}</small></div>
              {value && <div class="tv-end-num" style={{ background: colorOf(id) }}>{value}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** How far through the highlights (or the replay) we are, 0 to 1, by track time. */
function listProgress(list: Array<{ start: number; end: number }>, i: number, T: number): number {
  let total = 0, done = 0;
  list.forEach((it, k) => {
    const len = Math.max(1, it.end - it.start);
    total += len;
    if (k < i) done += len;
    else if (k === i) done += Math.max(0, Math.min(len, T - it.start));
  });
  return total ? done / total : 0;
}

export function TvView() {
  const s = useStore();
  const [leave, setLeave] = useState(false);
  useEffect(() => {
    if (!leave) return;
    const t = setTimeout(() => setLeave(false), 4000);
    return () => clearTimeout(t);
  }, [leave]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') leaveTv(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const h = s.highlights;
  const T = viewT();
  const onScreen = s.following ? s.followIds : [];
  const m = h?.done ? null : momentAt(T, onScreen);
  const third = m ? momentThird(m, T) : riderThird(onScreen);
  const replaying = !!h?.moment && !h.done;
  const playingDay = !!h && !h.done && !h.moment;
  const progress = h && !h.done ? listProgress(h.list, h.i, T) : 0;
  const ending = !!h?.done && !h.moment;
  return (
    <div class="tv-view" onPointerDown={() => { fullScreen(); setLeave(true); }} onPointerMove={() => setLeave(true)}>
      <div class="tv-vignette" />
      {replaying && <div class="tv-frame" />}
      {(replaying || playingDay) && (
        <div class="tv-replay"><span>{replaying ? 'Replay' : h?.date === s.today ? "Today's highlights" : 'Highlights'}</span><i><b style={{ width: `${progress * 100}%` }} /></i></div>
      )}
      {ending ? <EndCard /> : third && <LowerThird t={third} />}
      {!ending && <RiderBar skip={third?.ids ?? []} />}
      {leave && (
        <button type="button" class="tv-leave" onPointerDown={(e) => e.stopPropagation()} onClick={leaveTv}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          Leave TV view
        </button>
      )}
    </div>
  );
}
