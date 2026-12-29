// The rider strip: every moving rider's live speed, fastest first, then the
// rest with a word on what they are doing. Scrolls when they don't fit.
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { Rider } from '../api';
import { shownSpeed, onFootAt, onFootWord, showingLive } from '../derive';
import { focusOn } from '../map/map';
import { riderNow, type Look, type RiderNow } from '../replay';
import { driveProblem, goingToday, isToday, noDay, skiToday } from '../skiDays';
import { serverNow, state, update } from '../store';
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

/**
 * On the mountains nobody is skiing, so there is nothing to say, except on a
 * ski day (0.9.32): how far along the drive each one going is.
 */
export function onSkiDay(id: string): { text: string; tone: Tone } {
  const none = { text: '', tone: '' as Tone };
  const day = goingToday(id);
  const ls = state.lastSeen.get(id);
  const today = skiToday(day?.resort_id ?? '');
  // Said yesterday: over.
  if (ls && skiToday(day?.resort_id ?? '', ls.t) === today) {
    const t = ls.away?.t ?? ls.place?.t ?? ls.heading?.t ?? ls.back_at ?? null;
    const off = offMountainLine({ pos: null, look: 'away', t, spd: null, alt: null, ls });
    if (off) return { text: off, tone: '' };
  }
  if (!day) return none;
  return driveProblem(id, today) && serverNow() - (ls?.t ?? 0) > QUIET_MS ? { text: 'Phone needs setting up', tone: 'warn' } : { text: 'Going', tone: '' };
}
/** A phone heard from this recently is working, whatever it said about itself before. */
const QUIET_MS = 30 * 60_000;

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
  if (noDay()) return onSkiDay(id);
  switch (now.look) {
    case 'none': if (live && goingToday(id)) return onSkiDay(id);
      // A ski day they aren't on: they aren't expected.
      if (live && state.skiDays.some(isToday)) return { text: '', tone: '' };
      return { text: live || state.date === state.today || state.tracks.get(id)?.t.length ? 'Not out yet' : "Didn't ski", tone: '' };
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
  const open = noDay();
  const meId = s.me?.rider.id;
  // On the mountains only what my phone is doing now, not when it stopped.
  const word0 = meId ? myWord() : null;
  const mine = open && word0?.text.startsWith('Stopped ') && !word0.tone ? null : word0;
  const rows = [...s.riders.values()].map((r) => {
    const now = riderNow(r.id);
    // The same steady speed the dot's label shows.
    const spd = shownSpeed(r.id, now);
    return { r, now, spd, moving: spd != null };
  });
  const said = new Map(open ? rows.map(({ r }) => [r.id, onSkiDay(r.id)]) : []);
  const rank = (id: string) => {
    const w = said.get(id);
    return !w?.text ? 3 : w.text === 'Going' ? 2 : w.tone ? 1 : 0;
  };
  rows.sort((a, b) => {
    // My own phone first when it has something to say (waiting, saving battery, stopped).
    if (mine && a.r.id === meId) return -1;
    if (mine && b.r.id === meId) return 1;
    // On a ski day: whoever is on the road first, then a phone to fix, then the others going.
    if (open && rank(a.r.id) !== rank(b.r.id)) return rank(a.r.id) - rank(b.r.id);
    if (a.moving !== b.moving) return a.moving ? -1 : 1;
    if (a.moving && b.moving) return (b.spd ?? 0) - (a.spd ?? 0);
    return ORDER[a.now.look] - ORDER[b.now.look] || a.r.name.localeCompare(b.r.name);
  });
  const select = (r: Rider) => {
    // The rider already picked: a second tap closes them, like the X.
    if (s.selected === r.id) { backToEveryone(); return; }
    // Your own chip opens your day, like anyone's (your picture up top opens You).
    // With nobody skiing there is no day on their card: yours is under You.
    if (open) { update(r.id === meId ? { panel: 'you' } : { selected: r.id, panel: null, trail: null }); return; }
    const p = riderNow(r.id).pos;
    update({ selected: r.id, panel: null, trail: null });
    // After their card is up, so the dot lands above it.
    if (p) requestAnimationFrame(() => requestAnimationFrame(() => focusOn(p.lon, p.lat, 14.5)));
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
        const cls = `chip is-${open ? 'here' : now.look}${on ? ' is-selected' : ''}`;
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
            <Avatar r={r} size={36} look={now.look === 'riding' || open ? undefined : now.look} />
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
