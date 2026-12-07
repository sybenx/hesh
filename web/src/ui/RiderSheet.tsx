// A rider's day card (Rider): what they are doing now, speed, height and
// battery, the day's numbers, and the day's runs. Follow and Message.
import { useState } from 'preact/hooks';
import type { Segment } from '../api';
import { highestOf, onFootAt, onFootWord, placeOf, showingLive } from '../derive';
import { follow } from '../map/follow';
import { riderNow } from '../replay';
import { state, update } from '../store';
import { dayName } from '../time';
import { Avatar, useStore } from './common';
import { fmt, statusLine } from './format';
import { IconBattery, IconChat, IconClose, IconFollow, IconPause, IconPlay } from './icons';
import { togglePlay } from './Timeline';
import { DiffMark } from './TrailCard';
import { numbersLabel, openNumbers } from './Numbers';

/** Watch one run: replay from its start, following them. */
function showSegment(riderId: string, seg: Segment) {
  update({ viewTime: seg.start, selected: riderId, following: false, followIds: [], playing: true });
}

/** The day's runs, walks and hops, newest first. Lifts and standing around aren't what anyone looks back at. */
function DayList({ riderId }: { riderId: string }) {
  const [open, setOpen] = useState(false);
  const segs = (state.segments.get(riderId) ?? []).filter((x) => x.type === 'run' || x.type === 'walk' || x.type === 'hop');
  if (!segs.length) return null;
  const shown = open ? segs : segs.slice(-4);
  return (
    <div class="segs">
      <div class="segs-head">
        <h3 class="label">{state.date ? dayName(state.date, state.today, 'long') : 'Today'}</h3>
        {segs.length > 4 && <button class="link" onClick={() => setOpen(!open)}>{open ? 'Show fewer' : `Show all ${segs.length}`}</button>}
      </div>
      <ol>
        {[...shown].reverse().map((g) => (
          <li key={g.start}>
            <button class="seg" onClick={() => showSegment(riderId, g)}>
              <span class="seg-time">{fmt.clockShort(g.start)}</span>
              <DiffMark d={g.type === 'run' ? g.difficulty : null} />
              <span class="seg-name">{g.type === 'walk' ? 'Walked' : g.type === 'hop' ? 'Hopped across the flats' : g.name ?? 'Unnamed run'}</span>
              <span class="seg-num">{g.type === 'run' ? `${fmt.height(g.vertical_m)} drop` : fmt.distance(g.distance_m)}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function RiderSheet() {
  const s = useStore();
  const id = s.selected;
  const r = id ? s.riders.get(id) : undefined;
  if (!r || !id) return null;
  const live = showingLive();
  const now = riderNow(id);
  const ls = now.ls;
  const st = s.stats.get(id);
  const place = now.look === 'riding' ? placeOf(id, now) : null;
  const foot = now.look === 'riding' && !live ? onFootWord(onFootAt(id, now.t ?? 0)) : null;
  const status = foot ?? (place ? (place.kind === 'lift' ? `On ${place.name}` : `Riding ${place.name}`) : statusLine(now, live));
  const following = s.following && s.followIds.length === 1 && s.followIds[0] === id;
  return (
    <section class={`card glass sheet is-${now.look}`} aria-label={r.name}>
      <div class="sheet-head">
        <Avatar r={r} size={44} look={now.look === 'riding' ? undefined : now.look} />
        <div class="sheet-title">
          <h2>{r.name}</h2>
          <p class={`status is-${now.look}`}>{status}</p>
        </div>
        <button class="icon-btn" aria-label="Close" onClick={() => update({ selected: null })}><IconClose size={18} /></button>
      </div>
      <div class="sheet-body">
        {now.pos && (
          <div class="metrics">
            {now.look === 'riding' && (now.spd ?? 0) >= 0.5 && (
              <div class="metric"><div class="metric-v">{fmt.speed(now.spd)}</div><div class="metric-l">Speed</div></div>
            )}
            <div class="metric"><div class="metric-v">{fmt.height(now.alt)}</div><div class="metric-l">{live ? 'Elevation now' : 'Elevation'}</div></div>
            {live ? (
              <div class="metric">
                <div class="metric-v">{ls?.batt != null ? <span class={`batt${ls.batt <= (s.tunables?.battery_low_pct ?? 20) ? ' low' : ''}`}><IconBattery pct={ls.batt} /> {ls.batt}%</span> : '–'}</div>
                <div class="metric-l">Battery</div>
              </div>
            ) : (
              <div class="metric"><div class="metric-v">{now.t ? fmt.clock(now.t) : '–'}</div><div class="metric-l">At</div></div>
            )}
          </div>
        )}
        {st && st.run_count > 0 && (
          <div class="stats">
            <div><b>{st.run_count}</b><small>{st.run_count === 1 ? 'Run' : 'Runs'}</small></div>
            <div><b>{fmt.heightShort(st.vertical_m)}</b><small>Downhill</small></div>
            <div><b>{fmt.speed(st.top_speed_mps)}</b><small>Top speed</small></div>
            <div><b>{fmt.height(highestOf(id))}</b><small>Highest</small></div>
          </div>
        )}
        <DayList riderId={id} />
        {s.me && (st?.run_count ?? 0) > 0 && (
          <button type="button" class="link sheet-more" onClick={() => openNumbers(id)}>{numbersLabel(id)}</button>
        )}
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
