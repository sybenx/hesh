// The TV view's picture on top of the map (tv.ts drives it): LIVE while it
// follows whoever is riding; a lower third for who is on screen, or the
// moment that just happened, with one big number; in Live and highlights,
// where everyone is along the bottom; the Replay frame around an instant
// replay; the intro card each time the highlights start; and Leave TV view
// after a tap or a mouse move. The TV names everyone, never "You".
// Also TvPick: Play on a TV's two choices.
import { useEffect, useState } from 'preact/hooks';
import type { Moment } from '../api';
import { placeOf, showingLive, shownSpeed } from '../derive';
import { lookOfLive, riderNow, type RiderNow } from '../replay';
import { state, update, viewT } from '../store';
import { enterTv, fullScreen, leaveTv, tvIntro } from '../tv';
import { bestBits } from './bestBits';
import { useEscape, useStore } from './common';
import { IconChevron, IconClose, IconTv } from './icons';
import { dayName } from '../time';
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

/** How long a moment's graphic stays up, in real seconds on the TV whatever the replay speed. */
const MOMENT_SHOWN_REAL_MS = 7_000;
/** The replay player's usual speed (RUN_RATE in dayline.ts). */
const RUN_RATE = 20;

/** Track ms that go by per real ms right now: 1 live or paused, faster while a replay plays. */
function playRate(): number {
  if (state.viewTime === null || !state.playing) return 1;
  return state.highlights?.rate ?? RUN_RATE;
}

/** The moment to put up at time T: the instant replay's own, else one that just happened to anyone on screen. */
function momentAt(T: number, onScreen: string[]): Moment | null {
  const h = state.highlights;
  if (h?.moment) return h.moment;
  let best: Moment | null = null;
  for (const m of state.moments) {
    const until = m.kind === 'waiting' ? m.end : m.t + MOMENT_SHOWN_REAL_MS * playRate();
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
    // Steadied (shownSpeed): it doesn't blink on and off as they slow for a turn.
    const v = shownSpeed(ids[0], riderNow(ids[0]));
    if (v != null) big = split(fmt.speed(v));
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

/** Where everyone is right now, from what their phones last said (even while the highlights play an earlier moment). */
function liveNow(id: string): RiderNow {
  const ls = state.lastSeen.get(id);
  return { pos: null, look: lookOfLive(ls), t: ls?.t ?? null, spd: ls?.speed_mps ?? null, alt: null, ls };
}

/** Everyone out today along the bottom: color, name, where they are now. */
function RiderBar() {
  const ids = [...state.riders.keys()].filter((id) => state.tracks.has(id) || state.lastSeen.has(id));
  if (!ids.length) return null;
  return (
    <div class="tv-bar">
      {ids.map((id) => {
        const now = liveNow(id);
        const where = now.look === 'riding' ? (state.viewTime === null ? placeOf(id)?.name : null) ?? statusLine(now, true) : statusLine(now, true);
        return <div key={id} class="tv-seg"><b style={{ background: colorOf(id) }} />{nameOf(id)}<span>{where}</span></div>;
      })}
    </div>
  );
}

/** Short words for the intro card's rows, from each person's best bit. */
const SHORT: Array<[string, string]> = [
  ['Fastest in the group', 'Fastest'], ['Biggest air', 'Biggest air'], ['Longest run', 'Longest run'],
  ['First black run', 'First black run'], ['First blue run', 'First blue run'], ['Top speed', 'Top speed'],
];

/** Each time the highlights start: the day's bests, one person each. */
function IntroCard() {
  const s = state;
  const ids = [...s.stats.values()].filter((st) => st.run_count > 0).map((st) => st.rider_id).filter((id) => s.riders.has(id));
  if (!ids.length) return null;
  // Side by side only for riders who said yes to comparing (bestBits keeps that rule).
  const bits = bestBits(ids, rankingFor());
  const all = ids.map((id) => {
    const bit = bits.get(id) ?? '';
    const [label, value] = bit.includes(': ') ? bit.split(': ', 2) as [string, string] : [bit, ''];
    const k = SHORT.findIndex(([l]) => l === label);
    // A longest run shows its length; the name stays for the map.
    const v = label === 'Longest run' && value.includes(', ') ? value.slice(value.lastIndexOf(', ') + 2) : value;
    return { id, label: k >= 0 ? SHORT[k][1] : label, value: v, order: k < 0 ? 99 : k };
  }).filter((r) => r.label && r.value).sort((a, b) => a.order - b.order);
  // One of each kind first (Fastest, Biggest air...), then repeats if there's room.
  const seen = new Set<string>();
  const firsts = all.filter((r) => !seen.has(r.label) && !!seen.add(r.label));
  const rows = [...firsts, ...all.filter((r) => !firsts.includes(r))].slice(0, 4).sort((a, b) => a.order - b.order);
  // The group's total, never one person's number against another's.
  const runs = [...s.stats.values()].reduce((a, st) => a + st.run_count, 0);
  const down = [...s.stats.values()].reduce((a, st) => a + st.vertical_m, 0);
  const sub = `${runs} ${runs === 1 ? 'run' : 'runs'} · ${fmt.height(down)} downhill${ids.length > 1 ? ' together' : ''}`;
  const title = s.date === s.today ? "Today's highlights" : `Highlights from ${dayName(s.date!, s.today, 'long')}`;
  return (
    <div class="tv-end tv-intro">
      <div class="tv-end-title">{title}</div>
      <div class="tv-end-sub">{sub}</div>
      <div class="tv-end-rows">
        {rows.map((r) => (
          <div key={r.id} class="tv-end-row">
            <i style={{ background: colorOf(r.id) }} />
            <div class="tv-end-who"><b>{nameOf(r.id)}</b><small>{r.label}</small></div>
            <div class="tv-end-num" style={{ background: colorOf(r.id) }}>{r.value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Play on a TV: today there's a choice; an earlier day only has its highlights, so they just start. */
export function playOnTv() {
  if (state.date === state.today) update({ panel: 'tv-pick' });
  else { update({ panel: null }); enterTv('highlights'); }
}

/** Play on a TV: what it shows. */
export function TvPick() {
  const s = useStore();
  const open = s.panel === 'tv-pick';
  const close = () => update({ panel: null });
  useEscape(close, open);
  if (!open) return null;
  const today = s.date === s.today;
  const go = (mode: 'live' | 'highlights') => { update({ panel: null }); enterTv(mode); };
  return (
    <>
      <div class="scrim" onClick={close} />
      <section class="tv-pick" role="dialog" aria-label="Play on a TV">
        <i class="tv-pick-grip" aria-hidden="true" />
        <div class="tv-pick-head">
          <h2><IconTv size={22} />Play on a TV</h2>
          <button type="button" class="icon-btn" aria-label="Close" onClick={close}><IconClose size={18} /></button>
        </div>
        {today && (
          <button type="button" class="tv-pick-row is-first" onClick={() => go('live')}>
            <span><b>Live and highlights</b><small>Whoever is riding, and the highlights when nobody is</small></span>
            <IconChevron dir="right" size={18} />
          </button>
        )}
        <button type="button" class="tv-pick-row" onClick={() => go('highlights')}>
          <span><b>Highlights only</b><small>The day's highlights, over and over</small></span>
          <IconChevron dir="right" size={18} />
        </button>
      </section>
    </>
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
  const intro = tvIntro();
  const liveMode = s.tvMode === 'live' && s.date === s.today;
  const live = liveMode && !h && !intro && showingLive();
  return (
    <div class="tv-view" onPointerDown={() => { fullScreen(); setLeave(true); }} onPointerMove={() => setLeave(true)}>
      <div class={`tv-vignette${intro ? ' is-intro' : ''}`} />
      {replaying && <div class="tv-frame" />}
      {live && <div class="tv-replay tv-live"><i class="tv-live-dot" />LIVE</div>}
      {(replaying || playingDay) && (
        <div class="tv-replay"><span>{replaying ? 'Replay' : h?.date === s.today ? "Today's highlights" : 'Highlights'}</span><i><b style={{ width: `${progress * 100}%` }} /></i></div>
      )}
      {intro ? <IntroCard /> : third && <LowerThird t={third} />}
      {liveMode && !intro && !live && <RiderBar />}
      {leave && (
        <button type="button" class="tv-leave" onPointerDown={(e) => e.stopPropagation()} onClick={leaveTv}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          Leave TV view
        </button>
      )}
    </div>
  );
}
