// A rider's day card (Rider): what they are doing now, speed, height and
// battery, the day's numbers, and the day's runs. Follow and Message.
// Under those, their photos from the whole trip: the first row peeks out
// and pulling the card up shows them all (Save all sits by the battery).
// Looking back, a tapped rider's day shows on the timeline (Timeline.tsx);
// their name there opens this whole card, its chevron folds it again.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Segment } from '../api';
import { liftsOf, runName, runsOf } from '../dayline';
import { highestOf, onFootAt, onFootWord, placeOf, showingLive } from '../derive';
import { follow } from '../map/follow';
import { fitResort } from '../map/map';
import { onRoad } from '../map/roads';
import { riderNow } from '../replay';
import { changed, state, update, viewT } from '../store';
import { dayName } from '../time';
import { Avatar, useStore } from './common';
import { fmt, statusLine } from './format';
import { IconBattery, IconChat, IconChevron, IconClose, IconFollow, IconPause, IconPlay } from './icons';
import { showEveryone } from './Controls';
import { togglePlay } from './Timeline';
import { DiffMark } from './TrailCard';
import { numbersLabel, openNumbers } from './Numbers';
import { SomethingNewButton } from './TvBits';
import { PhotoGrid, SaveAll, useRiderPhotos } from './RiderPhotos';

/** Watch one run: replay from its start, following them. */
function showSegment(riderId: string, seg: Segment) {
  update({ viewTime: seg.start, selected: riderId, following: false, followIds: [], playing: true });
}

/**
 * The day's runs, walks and hops, newest first, a run down the same one
 * again with its lap ("Run 7 · Kestrel, lap 2"). Lifts and standing around aren't
 * what anyone looks back at. `more`: the one link to the rest (the day
 * page), in place of showing all of them here.
 */
function DayList({ riderId, until, more }: { riderId: string; until: number | null; more?: { label: string; go: () => void } }) {
  const [open, setOpen] = useState(false);
  // Looking back, only what they had done by the time shown.
  const segs = (state.segments.get(riderId) ?? []).filter((x) => (x.type === 'run' || x.type === 'walk' || x.type === 'hop') && (until === null || x.start <= until));
  if (!segs.length) return null;
  const shown = open ? segs : segs.slice(-4);
  // Runs carry their number in the day, as on the timeline.
  const run = new Map(runsOf(riderId).map((p) => [p.seg, p]));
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
              <span class="seg-name">{g.type === 'walk' ? 'Walked' : g.type === 'hop' ? 'Hopped across the flats' : (run.has(g) && runName(run.get(g)!)) || 'Unnamed run'}</span>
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
  if (live && now.ls?.spot) return statusLine(now, true);
  const place = now.look === 'riding' ? placeOf(id, now) : null;
  const foot = now.look === 'riding' && !live ? onFootWord(onFootAt(id, now.t ?? 0)) : null;
  return foot ?? (place ? (place.kind === 'lift' ? `On ${place.name}` : `Riding ${place.name}`) : statusLine(now, live));
}

/** Closing a tapped rider's card while looking back: the map stops following them too. */
/** Done with someone out on the road: back to whoever is still at the mountain, else to
 *  everyone on the road, framed once this card is gone. Following them, the map stays with them. */
function leaveRoad() {
  update({ selected: null });
  if (state.following) return;
  const skiing = [...state.riders.keys()].some((id) => riderNow(id).pos && riderNow(id).look !== 'stale' && !onRoad(id));
  requestAnimationFrame(() => requestAnimationFrame(() => (skiing ? fitResort() : showEveryone())));
}

export function closeRider() {
  const id = state.selected;
  const followed = !!id && state.following && !state.followAuto && state.followIds.length === 1 && state.followIds[0] === id;
  update(followed ? { selected: null, following: false, followIds: [] } : { selected: null });
}

/** Looking back, a rider's whole card (this one) is open over the timeline,
 *  rather than their day on the timeline. */
let cardFor: string | null = null;

/** Open a rider's whole card from their day on the timeline. */
export function openRiderCard(id: string) {
  cardFor = id;
  changed();
}

/** Fold the whole card back to their day on the timeline. */
export function foldRiderCard() {
  cardFor = null;
  changed();
}

/** The rider whose whole card is open over the timeline. */
export const riderCardOpen = () => (cardFor !== null && cardFor === state.selected ? cardFor : null);

/** How much of the first row of photos peeks out under the buttons, px. */
const PEEK = 56;

/**
 * At rest the card ends just past the buttons with the first photos peeking
 * out; scrolling into them pulls it up as tall as the screen allows. A
 * scroll or drag down once back at the top lets it settle again.
 */
function usePull(id: string | null, has: boolean) {
  const body = useRef<HTMLDivElement>(null);
  const [rest, setRest] = useState<number | null>(null);
  const [pulled, setPulled] = useState(false);
  const touchY = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = body.current;
    // Someone else's card starts at rest, scrolled to the top.
    setPulled(false);
    if (el) el.scrollTop = 0;
    if (!el || !has) { setRest(null); return; }
    const measure = () => {
      const grid = el.querySelector<HTMLElement>('.rider-photos');
      if (grid) setRest(Math.round(grid.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop + PEEK));
    };
    measure();
    // Anything above the photos changing size (Show all, a new run) moves them.
    const ro = new ResizeObserver(measure);
    for (const c of el.children) ro.observe(c);
    return () => ro.disconnect();
  }, [id, has]);
  const pull = (on: boolean) => { if (on !== pulled) setPulled(on); };
  // Scrolling into the photos pulls it up. Reaching the top again does not
  // let it down on its own (the browser also scrolls back as the card grows):
  // like a phone's own sheets, one more scroll or drag down at the top does.
  const onScroll = () => { if ((body.current?.scrollTop ?? 0) > 2) pull(true); };
  const atTop = () => (body.current?.scrollTop ?? 0) <= 0;
  const onWheel = (e: WheelEvent) => { if (pulled && e.deltaY < 0 && atTop()) pull(false); };
  const onTouchStart = (e: TouchEvent) => { touchY.current = e.touches[0]?.clientY ?? null; };
  const onTouchMove = (e: TouchEvent) => {
    const y0 = touchY.current, y = e.touches[0]?.clientY;
    if (pulled && y0 != null && y != null && y - y0 > 24 && atTop()) { touchY.current = null; pull(false); }
  };
  // Pulled: as tall as everything in it (the card's own limit stops it short of the top bar).
  const style = has && rest != null ? { maxHeight: `${pulled ? body.current?.scrollHeight ?? rest : rest}px` } : undefined;
  return { body, pulled, style, handlers: { onScroll, onWheel, onTouchStart, onTouchMove } };
}

/** `onFold`: looking back, a chevron folds the card back over the timeline. */
export function RiderSheet({ onFold }: { onFold?: () => void } = {}) {
  const s = useStore();
  const id = s.selected;
  const r = id ? s.riders.get(id) : undefined;
  const photos = useRiderPhotos(id);
  const pull = usePull(id, !!photos?.list.length);
  if (!r || !id) return null;
  const isMe = id === s.me?.rider.id;
  const live = showingLive();
  const now = riderNow(id);
  const ls = now.ls;
  const st = s.stats.get(id);
  const status = statusOf(id, now, live);
  const following = s.following && s.followIds.length === 1 && s.followIds[0] === id;
  return (
    <section class={`card glass sheet is-${now.look}${pull.pulled ? ' pulled' : ''}`} aria-label={r.name}>
      <div class="sheet-head">
        <Avatar r={r} size={44} look={now.look === 'riding' ? undefined : now.look} />
        <div class="sheet-title">
          <h2>{isMe ? 'You' : r.name}</h2>
          <p class={`status is-${now.look}`}>{status}</p>
        </div>
        {onFold && <button class="icon-btn" aria-label="Show less" aria-expanded={true} onClick={onFold}><IconChevron dir="down" size={18} /></button>}
        <button class="icon-btn" aria-label="Close" onClick={onFold ? closeRider : onRoad(id) ? leaveRoad : () => update({ selected: null })}><IconClose size={18} /></button>
      </div>
      <div class="sheet-body" ref={pull.body} {...pull.handlers} style={pull.style}>
        {(now.pos || photos?.zip) && (
          <div class="metrics">
            {now.look === 'riding' && (now.spd ?? 0) >= 0.5 && (
              <div class="metric"><div class="metric-v">{fmt.speed(now.spd)}</div><div class="metric-l">Speed</div></div>
            )}
            {now.alt != null && <div class="metric"><div class="metric-v">{fmt.height(now.alt)}</div><div class="metric-l">{live && !photos?.zip ? 'Elevation now' : 'Elevation'}</div></div>}
            {live && (
              <div class="metric">
                <div class="metric-v">{ls?.batt != null ? <span class={`batt${ls.batt <= (s.tunables?.battery_low_pct ?? 20) ? ' low' : ''}`}><IconBattery pct={ls.batt} /> {ls.batt}%</span> : '–'}</div>
                <div class="metric-l">Battery</div>
              </div>
            )}
            {photos?.zip && <div class="metric metric-save"><SaveAll zip={photos.zip} /></div>}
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
        {/* For a learner's parent: what no phone can tell ("Rode the chairlift alone"). */}
        {s.me && (r.level === 'first_time' || r.level === 'a_few_times') && (st?.run_count ?? 0) > 0 && <SomethingNewButton rider={r} class="sheet-more" />}
        <div class="sheet-actions">
          {/* On your own card there is nobody to follow or message. */}
          {!isMe && live && now.pos && (
            <button class={`btn${following ? ' primary' : ''}`} aria-pressed={following}
              onClick={() => (following ? update({ following: false, followIds: [] }) : follow([id]))}>
              <IconFollow size={18} /> {following ? 'Following' : 'Follow'}
            </button>
          )}
          {((st?.run_count ?? 0) > 0 || liftsOf(id).length > 0) && (
            <button class={`btn${s.playing ? ' primary' : ''}`} aria-pressed={s.playing} onClick={togglePlay}>
              {s.playing ? <IconPause /> : <IconPlay />} {s.playing ? 'Pause' : 'Replay'}
            </button>
          )}
          {!isMe && <button class="btn" onClick={() => update({ panel: 'chat', selected: null })}><IconChat size={18} /> Message</button>}
        </div>
        {photos && <PhotoGrid list={photos.list} />}
      </div>
    </section>
  );
}
