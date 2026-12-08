// A rider's day card (Rider): what they are doing now, speed, height and
// battery, the day's numbers, and the day's runs. Follow and Message.
// Looking back, a tapped rider's card starts folded (RiderPeek: face, name and
// what they are doing) above the timeline, so the slider stays in reach; a tap
// opens the whole card, its chevron folds it again.
import { useState } from 'preact/hooks';
import type { Segment } from '../api';
import { highestOf, onFootAt, onFootWord, placeOf, showingLive } from '../derive';
import { follow } from '../map/follow';
import { riderNow } from '../replay';
import { state, update, viewT } from '../store';
import { dayName } from '../time';
import { Avatar, useStore } from './common';
import { fmt, statusLine } from './format';
import { IconBattery, IconChat, IconChevron, IconClose, IconFollow, IconPause, IconPlay } from './icons';
import { togglePlay } from './Timeline';
import { DiffMark } from './TrailCard';
import { namedRuns, numbersLabel, openNumbers } from './Numbers';

/** Watch one run: replay from its start, following them. */
function showSegment(riderId: string, seg: Segment) {
  update({ viewTime: seg.start, selected: riderId, following: false, followIds: [], playing: true });
}

/**
 * The day's runs, walks and hops, newest first, a run down the same one
 * again with its lap ("Kestrel, lap 2"). Lifts and standing around aren't
 * what anyone looks back at. `more`: the one link to the rest (the day
 * page), in place of showing all of them here.
 */
function DayList({ riderId, until, more }: { riderId: string; until: number | null; more?: { label: string; go: () => void } }) {
  const [open, setOpen] = useState(false);
  // Looking back, only what they had done by the time shown.
  const segs = (state.segments.get(riderId) ?? []).filter((x) => (x.type === 'run' || x.type === 'walk' || x.type === 'hop') && (until === null || x.start <= until));
  if (!segs.length) return null;
  const laps = new Map(namedRuns(segs).map(({ seg, name }) => [seg.start, name]));
  const shown = open ? segs : segs.slice(-4);
  return (
    <div class="segs">
      <div class="segs-head">
        <h3 class="label">{state.date ? dayName(state.date, state.today, 'long') : 'Today'}</h3>
        {more ? <button class="link" onClick={more.go}>{more.label}</button>
          : segs.length > 4 && <button class="link" onClick={() => setOpen(!open)}>{open ? 'Show fewer' : `Show all ${segs.length}`}</button>}
      </div>
      <ol>
        {[...shown].reverse().map((g) => (
          <li key={g.start}>
            <button class="seg" onClick={() => showSegment(riderId, g)}>
              <span class="seg-time">{fmt.clock(g.start)}</span>
              <DiffMark d={g.type === 'run' ? g.difficulty : null} />
              <span class="seg-name">{g.type === 'walk' ? 'Walked' : g.type === 'hop' ? 'Hopped across the flats' : laps.get(g.start) ?? 'Unnamed run'}</span>
              <span class="seg-num">{g.type === 'run' ? `${fmt.height(g.vertical_m)} drop` : fmt.distance(g.distance_m)}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Looking back: their runs, downhill and top speed by the time shown, from the runs they had finished. */
function SoFar({ id, T }: { id: string; T: number }) {
  const runs = (state.segments.get(id) ?? []).filter((g) => g.type === 'run' && g.end <= T);
  if (!runs.length) return null;
  const down = runs.reduce((a, g) => a + g.vertical_m, 0);
  const top = runs.reduce((a, g) => Math.max(a, g.top_speed_mps), 0);
  return (
    <div class="stats">
      <div><b>{runs.length}</b><small>{runs.length === 1 ? 'Run' : 'Runs'}</small></div>
      <div><b>{fmt.height(down)}</b><small>Downhill</small></div>
      <div><b>{fmt.speed(top)}</b><small>Top speed</small></div>
    </div>
  );
}

/** What they are doing at the time shown: "Riding Sunday Stroll", "On Juniper Express". */
function statusOf(id: string, now: ReturnType<typeof riderNow>, live: boolean): string {
  const place = now.look === 'riding' ? placeOf(id, now) : null;
  const foot = now.look === 'riding' && !live ? onFootWord(onFootAt(id, now.t ?? 0)) : null;
  return foot ?? (place ? (place.kind === 'lift' ? `On ${place.name}` : `Riding ${place.name}`) : statusLine(now, live));
}

/** Closing a tapped rider's card while looking back: the map stops following them too. */
export function closeRider() {
  const id = state.selected;
  const followed = !!id && state.following && !state.followAuto && state.followIds.length === 1 && state.followIds[0] === id;
  update(followed ? { selected: null, following: false, followIds: [] } : { selected: null });
}

/** A tapped rider's card, folded, over the timeline while looking back. */
export function RiderPeek({ onOpen }: { onOpen: () => void }) {
  const s = useStore();
  const id = s.selected;
  const r = id ? s.riders.get(id) : undefined;
  if (!r || !id) return null;
  const now = riderNow(id);
  return (
    <section class={`card glass sheet peek is-${now.look}`} aria-label={r.name}>
      <div class="sheet-head">
        <button type="button" class="peek-open" aria-expanded={false} onClick={onOpen}>
          <Avatar r={r} size={36} look={now.look === 'riding' ? undefined : now.look} />
          <span class="sheet-title">
            <b class="peek-name">{r.name}</b>
            <span class={`status is-${now.look}`}>{statusOf(id, now, false)}</span>
          </span>
          <span class="peek-chev" aria-hidden="true"><IconChevron dir="up" size={18} /></span>
        </button>
        <button class="icon-btn" aria-label="Close" onClick={closeRider}><IconClose size={18} /></button>
      </div>
    </section>
  );
}

/** `onFold`: looking back, a chevron folds the card back over the timeline. */
export function RiderSheet({ onFold }: { onFold?: () => void } = {}) {
  const s = useStore();
  const id = s.selected;
  const r = id ? s.riders.get(id) : undefined;
  if (!r || !id) return null;
  const live = showingLive();
  const now = riderNow(id);
  const ls = now.ls;
  const st = s.stats.get(id);
  const status = statusOf(id, now, live);
  const following = s.following && s.followIds.length === 1 && s.followIds[0] === id;
  return (
    <section class={`card glass sheet is-${now.look}`} aria-label={r.name}>
      <div class="sheet-head">
        <Avatar r={r} size={44} look={now.look === 'riding' ? undefined : now.look} />
        <div class="sheet-title">
          <h2>{r.name}</h2>
          <p class={`status is-${now.look}`}>{status}</p>
        </div>
        {onFold && <button class="icon-btn" aria-label="Show less" aria-expanded={true} onClick={onFold}><IconChevron dir="down" size={18} /></button>}
        <button class="icon-btn" aria-label="Close" onClick={onFold ? closeRider : () => update({ selected: null })}><IconClose size={18} /></button>
      </div>
      <div class="sheet-body">
        {now.pos && (
          <div class="metrics">
            {now.look === 'riding' && (now.spd ?? 0) >= 0.5 && (
              <div class="metric"><div class="metric-v">{fmt.speed(now.spd)}</div><div class="metric-l">Speed</div></div>
            )}
            <div class="metric"><div class="metric-v">{fmt.height(now.alt)}</div><div class="metric-l">{live ? 'Elevation now' : 'Elevation'}</div></div>
            {live && (
              <div class="metric">
                <div class="metric-v">{ls?.batt != null ? <span class={`batt${ls.batt <= (s.tunables?.battery_low_pct ?? 20) ? ' low' : ''}`}><IconBattery pct={ls.batt} /> {ls.batt}%</span> : '–'}</div>
                <div class="metric-l">Battery</div>
              </div>
            )}
          </div>
        )}
        {live ? (st && st.run_count > 0 && (
          <div class="stats">
            <div><b>{st.run_count}</b><small>{st.run_count === 1 ? 'Run' : 'Runs'}</small></div>
            <div><b>{fmt.height(st.vertical_m)}</b><small>Downhill</small></div>
            <div><b>{fmt.speed(st.top_speed_mps)}</b><small>Top speed</small></div>
            <div><b>{fmt.height(highestOf(id))}</b><small>Highest</small></div>
          </div>
        )) : <SoFar id={id} T={viewT()} />}
        <DayList riderId={id} until={live ? null : viewT()}
          more={s.me && (st?.run_count ?? 0) > 0 ? { label: numbersLabel(id), go: () => openNumbers(id) } : undefined} />
      </div>
      <div class="sheet-actions">
        {live && now.pos && (
          <button class={`btn${following ? ' primary' : ''}`} aria-pressed={following}
            onClick={() => (following ? update({ following: false, followIds: [] }) : follow([id]))}>
            <IconFollow size={18} /> {following ? 'Following' : 'Follow'}
          </button>
        )}
        {(st?.run_count ?? 0) > 0 && (
          <button class={`btn${s.playing ? ' primary' : ''}`} aria-pressed={s.playing} onClick={togglePlay}>
            {s.playing ? <IconPause /> : <IconPlay />} {s.playing ? 'Pause' : 'Replay'}
          </button>
        )}
        <button class="btn" onClick={() => update({ panel: 'chat', selected: null })}><IconChat size={18} /> Message</button>
      </div>
    </section>
  );
}
