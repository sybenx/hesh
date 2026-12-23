// The rider strip: every moving rider's live speed, fastest first, then the
// rest with a word on what they are doing. Scrolls when they don't fit.
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { Rider } from '../api';
import { shownSpeed, onFootAt, onFootWord, showingLive } from '../derive';
import { focusOn } from '../map/map';
import { onRoad, showOnRoad } from '../map/roads';
import { riderNow, type Look, type RiderNow } from '../replay';
import { state, update } from '../store';
import { Avatar } from './common';
import { backToEveryone } from './Timeline';
import { fmt, offMountainLine } from './format';

const ORDER: Record<Look, number> = { riding: 0, away: 1, waiting: 1, paused: 2, stopped: 3, stale: 4, none: 5 };

type Tone = '' | 'warn' | 'alert';

/** What my own phone is doing, from the app's tracker state (inside the Android app). */
function myWord(): { text: string; tone: Tone } | null {
  const t = state.tracker;
  if (!t) return null;
  if (t.state === 'waiting') return { text: 'Waiting for the mountain', tone: '' };
  if (t.stop_reason === 'location_off' && t.state !== 'idle') return { text: 'Stopped, location off', tone: 'alert' };
  if (t.state === 'stopped' && t.stop_reason === 'low_battery') return { text: t.battery_pct != null ? `Stopped, battery ${t.battery_pct}%` : 'Stopped, battery low', tone: 'alert' };
  if (t.state === 'stopped' && t.stopped_at_ms && (t.stop_reason === 'day_over' || t.stop_reason === 'boundary')) return { text: `Stopped ${fmt.clock(t.stopped_at_ms)}`, tone: '' };
  if ((t.state === 'recording' || t.state === 'paused') && t.low_power && !t.charging) return { text: 'Saving battery', tone: 'warn' };
  return null;
}

/** One short word for a rider who is not moving. */
function wordFor(id: string, now: RiderNow, live: boolean): { text: string; tone: Tone } {
  const ls = now.ls;
  if (live && ls) {
    const off = offMountainLine(now);
    if (off) return { text: off, tone: '' };
    if (now.look === 'stale' && now.t !== null) return { text: fmt.ago(now.t), tone: '' };
    if (ls.fault === 'location_off') return { text: 'Stopped, location off', tone: 'alert' };
    if (ls.fault) return { text: "Can't record", tone: 'alert' };
    if (ls.state === 'waiting') return { text: 'Waiting for the mountain', tone: '' };
    if (now.look === 'stale' && ls.state !== 'stopped') return { text: 'No location yet', tone: '' };
    if (ls.state === 'paused') return { text: 'Paused', tone: '' };
    if (ls.state === 'stopped') {
      if (ls.reason === 'low_battery') return { text: ls.batt != null ? `Stopped, battery ${ls.batt}%` : 'Stopped, battery low', tone: 'alert' };
      return { text: ls.state_since != null ? `Stopped ${fmt.clock(ls.state_since)}` : 'Stopped', tone: '' };
    }
    if (now.look === 'away') return { text: 'Off the slopes', tone: '' };
    if (ls.low_power) return { text: 'Saving battery', tone: 'warn' };
    return { text: 'Riding', tone: '' };
  }
  // On the mountains there is no day to say anything about.
  if (state.mountains) return { text: '', tone: '' };
  switch (now.look) {
    case 'none': return { text: live || state.date === state.today || state.tracks.get(id)?.t.length ? 'Not out yet' : "Didn't ski", tone: '' };
    case 'paused': return { text: 'Paused', tone: '' };
    case 'stopped': return { text: 'Stopped', tone: '' };
    case 'away': return { text: 'Off the slopes', tone: '' };
    case 'stale': return { text: now.t ? `Last seen ${fmt.clock(now.t)}` : 'Not moving', tone: '' };
    default: return { text: onFootWord(onFootAt(id, now.t ?? 0)) ?? 'Riding', tone: '' };
  }
}

export function RiderStrip() {
  const s = state;
  const nav = useRef<HTMLElement>(null);
  const firstId = useRef<string | null>(null);
  const live = showingLive();
  const meId = s.me?.rider.id;
  // On the mountains only what my phone is doing now, not when it stopped.
  const word0 = meId ? myWord() : null;
  const mine = s.mountains && word0?.text.startsWith('Stopped ') && !word0.tone ? null : word0;
  const rows = [...s.riders.values()].map((r) => {
    const now = riderNow(r.id);
    // The same steady speed the dot's label shows.
    const spd = shownSpeed(r.id, now);
    return { r, now, spd, moving: spd != null };
  });
  rows.sort((a, b) => {
    // My own phone first when it has something to say (waiting, saving battery, stopped).
    if (mine && a.r.id === meId) return -1;
    if (mine && b.r.id === meId) return 1;
    if (a.moving !== b.moving) return a.moving ? -1 : 1;
    if (a.moving && b.moving) return (b.spd ?? 0) - (a.spd ?? 0);
    return ORDER[a.now.look] - ORDER[b.now.look] || a.r.name.localeCompare(b.r.name);
  });
  const select = (r: Rider) => {
    // The rider already picked: a second tap closes them, like the X.
    if (s.selected === r.id) { backToEveryone(); return; }
    // Your own chip opens your day, like anyone's (your picture up top opens You).
    const p = riderNow(r.id).pos;
    const road = onRoad(r.id);
    if (s.mountains) return;
    update({ selected: r.id, panel: null, trail: null });
    // After their card is up, so the dot lands above it.
    if (p) requestAnimationFrame(() => requestAnimationFrame(() => (road ? showOnRoad(road) : focusOn(p.lon, p.lat, 14.5))));
  };
  const followed = new Set(s.following ? s.followIds : []);
  // A new rider at the front (fastest now, or my own news) scrolls into view;
  // the browser would otherwise keep the old first chip where it was.
  const first = rows[0]?.r.id ?? null;
  // Someone cut off at the edge: the strip fades out there, so it reads as more to scroll to.
  const more = () => { const n = nav.current; if (n) n.classList.toggle('more', n.scrollLeft + n.clientWidth < n.scrollWidth - 4); };
  useLayoutEffect(() => {
    if (first !== firstId.current) {
      firstId.current = first;
      nav.current?.scrollTo({ left: 0 });
    }
    more();
  });
  if (!rows.length) return s.phase === 'ready' ? <div class="strip strip-empty">Nobody has joined yet</div> : null;
  return (
    <nav class="strip" aria-label="Riders" ref={nav} onScroll={more}>
      {rows.map(({ r, now, spd, moving }) => {
        const me = r.id === meId;
        const word = me && mine ? mine : null;
        const on = s.selected === r.id || (followed.size > 1 && followed.has(r.id));
        const cls = `chip is-${s.mountains ? 'here' : now.look}${on ? ' is-selected' : ''}`;
        if (moving && !word) {
          const sp = fmt.speedParts(spd);
          return (
            <button key={r.id} class={`${cls} is-speed`} style={{ '--c': r.color } as never} onClick={() => select(r)}>
              <Avatar r={r} size={36} />
              <span class="chip-text">
                <small class="chip-name">{me ? 'You' : r.name}</small>
                <span class="chip-speed num"><b>{sp.n}</b><small>{sp.unit}</small></span>
              </span>
            </button>
          );
        }
        const w = word ?? wordFor(r.id, now, live);
        return (
          <button key={r.id} class={cls} style={{ '--c': r.color } as never} onClick={() => select(r)}>
            <Avatar r={r} size={36} look={now.look === 'riding' || s.mountains ? undefined : now.look} />
            <span class="chip-text">
              <b>{r.name}</b>
              {w.text && <small class={w.tone ? `tone-${w.tone}` : ''}>{w.text}</small>}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
