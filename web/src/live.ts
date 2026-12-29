// Wires the server to the store: picks the trip, loads the resort and the
// chosen day, follows the live stream, tops the day up when late data lands,
// and keeps chat and photos current.
import { api, HttpError, uuid, type Day, type LastSeen, type Media, type Message, type Moment, type ResortStatus, type StreamEvent, type Trip } from './api';
import { getToken, onTokenChange } from './auth';
import { LiveStream } from './stream';
import { changed, mergeTrack, serverNow, state, subscribe, toast, update, type ChatItem } from './store';
import { map, refitIfUntouched, showResort } from './map/map';
import { applyStatus } from './map/status';
import { openOnViewer, resetAutoFollow } from './map/follow';
import { setMomentSource } from './map/director';
import { setSkiDays } from './skiDays';
import { setSpots } from './spots';
import { showingLive } from './derive';
import { areaResort } from './area';
import { autoSavePackage, checkSaved, setPrimer } from './offline';
import { keepTrying } from './retry';
import { openStatusInApp } from './nativeApp';
import { localDate, tripDays } from './time';
import { applyCompare } from './ui/compareData';

export { localDate };

/** Trips build themselves from ride days: newest first. */
function newestFirst(trips: Trip[]): Trip[] {
  return [...trips].sort((a, b) => b.end_date.localeCompare(a.end_date) || b.start_date.localeCompare(a.start_date));
}

/** The group's current trip if anyone rode today, else the most recent one. */
/**
 * The trip the map opens on: the one going on now, else the newest. A trip
 * at a hidden test area (only organizers see those) never wins unless someone
 * is riding there right now; the day picker still has it.
 */
function pickTrip(trips: Trip[]): Trip | null {
  return trips.find((t) => t.status === 'current') ?? newestFirst(trips.filter((t) => !t.resort.hidden))[0] ?? null;
}

// The last trip list, so the map opens with no signal even where the
// service worker has nothing (first visit, plain http).
const TRIPS_KEY = 'corduroy.trips';
function saveTrips(trips: Trip[]) {
  try { localStorage.setItem(TRIPS_KEY, JSON.stringify(trips)); } catch { /* fine */ }
}
function savedTrips(): Trip[] | null {
  try { const t = JSON.parse(localStorage.getItem(TRIPS_KEY) ?? 'null'); return Array.isArray(t) ? t : null; } catch { return null; }
}

function todayOf(trip: Trip) {
  return localDate(serverNow(), trip.resort.timezone);
}

function refreshDays() {
  const trip = state.trip;
  if (!trip) return;
  const today = todayOf(trip);
  state.today = today;
  // Ride days only (rest days are left out). Someone riding today makes
  // today a ride day even before the trip list says so.
  const days = new Set(trip.days ?? tripDays(trip.start_date, trip.end_date, today));
  if (trip.status === 'current') days.add(today);
  state.days = [...days].sort();
}

let resortShown: string | null = null;
async function useTrip(trip: Trip, date?: string) {
  const same = state.trip?.id === trip.id;
  update({ trip, phase: 'ready', lookResort: null, mountains: false });
  refreshDays();
  if (resortShown !== trip.resort.id) {
    const id = trip.resort.id;
    resortShown = id;
    // Retried until it works: a failed first load must not leave a blank map.
    void keepTrying(async () => {
      const pkg = await api.pkg(id);
      if (resortShown !== id) return;
      update({ pkg });
      void loadStatus(id);
      await showResort(pkg);
      void openOnViewer();
      void autoSavePackage(pkg);
    }, { label: 'resort package', stillWanted: () => resortShown === id });
  }
  if (date && date !== state.date) void showDay(date);
  else if (!same || !state.date) {
    // Today when someone rode today, else the trip's last ride day.
    const today = state.today!;
    const d = state.days.includes(today) ? today : state.days[state.days.length - 1] ?? today;
    void showDay(d);
  }
}

/** Show a trip (and day) the viewer picked; the live stream won't switch away from it. */
export function openTrip(t: Trip, date?: string) {
  state.userPickedTrip = true;
  if (state.trip?.id !== t.id) state.trip = null;
  void useTrip(t, date);
}

// ---------------------------------------------------------------- trips list

function setTrips(trips: Trip[]) {
  saveTrips(trips);
  state.trips = newestFirst(trips);
  // Keep the shown trip's days fresh (a new ride day appears as people ride).
  const shown = state.trip && state.trips.find((t) => t.id === state.trip!.id);
  if (shown) { state.trip = shown; refreshDays(); }
  changed();
}

let tripsTimer: number | null = null;
/** Fetch the trip list again (a new ride day or a whole new trip may be there). */
export function refreshTripsSoon(delay = 1500) {
  if (tripsTimer !== null) return;
  tripsTimer = window.setTimeout(async () => {
    tripsTimer = null;
    try {
      const { trips } = await api.trips();
      setTrips(trips);
      const cur = state.trips.find((t) => t.status === 'current');
      if (!state.trip && !state.lookResort) {
        // On the mountains: only someone skiing now opens a trip (not over a viewer who went there by hand).
        const t = state.mountains ? (state.userPickedTrip ? null : cur) : pickTrip(state.trips);
        if (t) void useTrip(t);
      } else if (cur && state.trip && cur.id !== state.trip.id && !state.userPickedTrip) {
        // Riding started at another resort, or a new trip began: follow it.
        state.trip = null;
        void useTrip(cur);
      }
    } catch (e) {
      console.warn('trips', e);
    }
  }, delay);
}

// ---------------------------------------------------------------- no trips yet

/** Before any trip: show a resort to look around (the only one, or the picked one). */
export async function lookAtResort(id: string) {
  update({ lookResort: id });
  // Remembered for this visit only.
  try { localStorage.setItem('corduroy.lookResort', id); } catch { /* fine */ }
  const pkg = await keepTrying(() => api.pkg(id), { label: 'resort package', stillWanted: () => state.lookResort === id && !state.trip });
  if (!pkg || state.lookResort !== id || state.trip) return;
  resortShown = id;
  update({ pkg });
  void loadStatus(id);
  // Already on the map (back from the mountains to the same one): nothing to draw again.
  if (areaResort() !== id) await showResort(pkg);
  void openOnViewer();
  void checkSaved(pkg);
}

/** Off the shown trip and day. */
function leaveTrip() {
  dayReq++;
  state.trip = null;
  state.tracks.clear(); state.segments.clear(); state.events.clear(); state.media.clear(); state.stats.clear(); state.moments = []; state.notes = []; state.momentCard = null;
  state.tracksRev++;
  update({ date: null, days: [], viewTime: null, selected: null, following: false, followAuto: false, followIds: [], dayLoading: false, phase: state.trips.length ? 'ready' : 'no-trip' });
}

/** With trips around: leave the trip and look at any resort's map (say, Vail). */
export function lookAround(id: string) {
  leaveTrip();
  update({ mountains: false });
  void lookAtResort(id);
}

// ---------------------------------------------------------------- all the mountains

const currentTrip = () => state.trips.find((t) => t.status === 'current') ?? null;

/** Two or more mountains: there is a map of them all. */
export function hasMountains(): boolean {
  return state.resorts.filter((r) => !r.hidden).length > 1;
}

/** Zoom out to all the mountains. */
export function openMountains() {
  leaveTrip();
  // Gone there while someone is skiing: they stay, rather than being pulled back.
  state.userPickedTrip = !!currentTrip();
  update({ mountains: true, lookResort: null, highlights: null, history: false, playing: false, trail: null, panel: null });
}

/** A mountain tapped on the map of them all: live when someone is skiing there, else a look around. */
export function openMountain(id: string) {
  const cur = state.trips.find((t) => t.status === 'current' && t.resort.id === id);
  if (cur) { state.userPickedTrip = false; void useTrip(cur); } else lookAround(id);
}

/** What the map opens on: whoever is skiing, live; nobody skiing, all the mountains. Never an old day. */
async function goHome() {
  const cur = currentTrip();
  state.userPickedTrip = false;
  if (cur) { state.trip = null; await useTrip(cur); return; }
  if (!state.resorts.length) await loadResorts();
  // No signal: the mountains of the trips saved on this phone.
  if (!state.resorts.length) update({ resorts: [...new Map(state.trips.map((t) => [t.resort.id, t.resort])).values()] });
  if (hasMountains()) { openMountains(); return; }
  const only = state.resorts.find((r) => !r.hidden) ?? pickTrip(state.trips)?.resort;
  if (only) lookAround(only.id);
}

/** From looking around back to the current trip, or the latest one. */
export function backToTrip() {
  update({ lookResort: null });
  void goHome();
}

export async function loadResorts() {
  try {
    const res = await api.resorts();
    update({ resorts: [...res.resorts].sort((a, b) => a.name.localeCompare(b.name)) });
  } catch (e) { console.warn('resorts', e); }
}

/** After an organizer change: fetch riders and trips again, and move off anything removed. */
export async function afterGroupChange(opts: { removedRider?: string } = {}) {
  const gone = opts.removedRider;
  if (gone) {
    state.riders.delete(gone);
    state.lastSeen.delete(gone);
    state.tracks.delete(gone);
    state.stats.delete(gone);
    state.segments.delete(gone);
    for (const [id, m] of state.messages) if (m.rider_id === gone) state.messages.delete(id);
    for (const [id, m] of state.media) if (m.rider_id === gone) state.media.delete(id);
    if (state.selected === gone) state.selected = null;
    state.tracksRev++;
  }
  try {
    const g = await api.group();
    const keep = new Set(g.riders.map((r) => r.id));
    for (const r of g.riders) state.riders.set(r.id, r);
    for (const id of [...state.riders.keys()]) if (!keep.has(id)) state.riders.delete(id);
    if (state.me) { const mine = g.riders.find((r) => r.id === state.me!.rider.id); if (mine) state.me = { ...state.me, rider: mine, group: g }; }
  } catch (e) { console.warn('group', e); }
  try {
    const { trips } = await api.trips();
    setTrips(trips);
    if (state.trip && !state.trips.some((t) => t.id === state.trip!.id)) {
      // The shown trip was removed (or its area hidden).
      state.userPickedTrip = false;
      dayReq++;
      state.trip = null;
      state.tracks.clear(); state.segments.clear(); state.events.clear(); state.media.clear(); state.stats.clear(); state.moments = []; state.notes = []; state.momentCard = null;
      state.tracksRev++;
      update({ date: null, days: [], viewTime: null });
      const next = pickTrip(state.trips);
      if (next) void useTrip(next);
      else { resortShown = null; update({ lookResort: null }); void showEmptyState(); }
    }
  } catch (e) { console.warn('trips', e); }
  changed();
}

async function showEmptyState() {
  update({ phase: 'no-trip' });
  const res = await keepTrying(() => api.resorts(), { label: 'resorts', stillWanted: () => !state.trip });
  if (!res || state.trip) return;
  const resorts = [...res.resorts].sort((a, b) => a.name.localeCompare(b.name));
  update({ resorts });
  // The resort looked at last time (kept across app restarts), else the first real one (not a hidden test area).
  let last: string | null = null;
  try { last = localStorage.getItem('corduroy.lookResort'); } catch { /* fine */ }
  const first = resorts.find((r) => r.id === last) ?? resorts.find((r) => !r.hidden) ?? resorts[0];
  if (first && !state.lookResort) void lookAtResort(first.id);
}

function upsertMedia(m: Media) {
  if (!state.trip || !state.date) return;
  if (localDate(m.taken_at, state.trip.resort.timezone) !== state.date) return;
  state.media.set(m.id, m);
}

function addMessages(list: Message[]) {
  for (const m of list) state.messages.set(m.id, { ...m });
}

function applyDay(d: Day, full: boolean) {
  for (const r of d.riders) state.riders.set(r.id, r);
  if (full) {
    state.tracks.clear();
    state.segments.clear();
    state.events.clear();
    state.media.clear();
    state.stats.clear();
  }
  for (const tr of d.tracks) {
    // `full` (contract 0.2.6): the rider's track changed other than by new
    // points (a Garmin import replaced phone fixes); replace, don't merge.
    if (tr.full) { state.tracks.delete(tr.rider_id); state.tracksRev++; }
    mergeTrack(tr.rider_id, tr);
  }
  for (const s of d.stats) state.stats.set(s.rider_id, s);
  applyCompare(d, full);
  // Segments come in full for every rider with new data.
  const segs = new Map<string, typeof d.segments>();
  for (const s of d.segments) (segs.get(s.rider_id) ?? segs.set(s.rider_id, []).get(s.rider_id)!).push(s);
  for (const [id, list] of segs) state.segments.set(id, list.sort((a, b) => a.start - b.start));
  for (const e of d.events) {
    // Top-ups carry new and changed events: replace by id.
    const list = state.events.get(e.rider_id) ?? [];
    const i = list.findIndex((x) => x.id === e.id);
    if (i >= 0) list[i] = e; else list.push(e);
    list.sort((a, b) => a.t - b.t);
    state.events.set(e.rider_id, list);
  }
  for (const m of d.media) state.media.set(m.id, m);
  for (const id of d.removed_media ?? []) state.media.delete(id);
  // Moments come whole every time (0.9.8); none from an older server.
  if (d.moments) setMoments(d.moments);
  else if (full) setMoments([]);
  // Notes too (0.9.20).
  if (d.notes) state.notes = [...d.notes].sort((a, b) => a.t - b.t);
  else if (full) state.notes = [];
  addMessages(d.messages);
  if (d.last_seen) {
    for (const ls of d.last_seen) {
      const cur = state.lastSeen.get(ls.rider_id);
      if (!cur || ls.t >= cur.t) state.lastSeen.set(ls.rider_id, ls);
    }
  }
  state.cursor = d.cursor;
  state.tracksRev++;
  changed();
}

let dayReq = 0;
let dayLoading: Promise<void> | null = null;
let dayShown: ((date: string) => void) | null = null;

/** Called each time a day picked or opened has loaded (the highlights start from here). */
export function onDayShown(f: (date: string) => void) {
  dayShown = f;
}

/** Show a day of the trip. Today opens live; a past day opens at its end.
 *  `loaded`: the day as just fetched (the TV's show has it already). */
export async function showDay(date: string, loaded?: Day) {
  const trip = state.trip;
  if (!trip) return;
  refreshDays();
  const req = ++dayReq;
  const isToday = date === state.today;
  update({ date, cursor: null, dayLoading: true, viewTime: null, selected: null, following: false, followAuto: false, followIds: [] });
  resetAutoFollow();
  state.tracks.clear();
  state.segments.clear();
  state.events.clear();
  state.media.clear();
  state.stats.clear();
  state.moments = [];
  state.notes = [];
  state.momentCard = null;
  state.tracksRev++;
  if (date < trip.start_date || date > trip.end_date) {
    update({ dayLoading: false });
    return;
  }
  const run = async () => {
    try {
      const d = loaded ?? await keepTrying(() => api.day(trip.id, date), { label: 'day', stillWanted: () => req === dayReq });
      if (!d || req !== dayReq) return;
      applyDay(d, true);
      refitIfUntouched();
      void openOnViewer();
      if (!isToday) {
        // A past day opens at the end of its last track.
        let end = 0;
        for (const tr of state.tracks.values()) if (tr.t.length) end = Math.max(end, tr.t[tr.t.length - 1]);
        update({ viewTime: end || null });
        if (!end) update({ viewTime: serverNow() - 1 });
      }
      dayShown?.(date);
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) console.warn('day', e);
    } finally {
      if (req === dayReq) update({ dayLoading: false });
    }
  };
  dayLoading = run().finally(() => { dayLoading = null; });
  return dayLoading;
}

/** Load the shown day again in full, keeping the replay time. */
export async function reloadDay() {
  const { trip, date } = state;
  if (!trip || !date) return;
  const req = dayReq;
  const d = await keepTrying(() => api.day(trip.id, date), { label: 'day', stillWanted: () => req === dayReq });
  if (d && req === dayReq) applyDay(d, true);
}

// ---------------------------------------------------------------- run status

/** The shown resort's run and lift status (404: nobody has shared one yet). */
export async function loadStatus(resortId: string) {
  let st: ResortStatus | null = null;
  try { st = await api.resortStatus(resortId); }
  catch (e) { if (!(e instanceof HttpError && e.status === 404)) { console.warn('status', e); return; } }
  if (state.pkg?.resort.id !== resortId) return;
  update({ resortStatus: st });
  applyStatus(map, resortId, st);
}

/** The resort's own status page: through the Android app when it can read and share it, else a new tab. */
export function openStatusPage(resortId: string, url: string | null | undefined) {
  if (openStatusInApp(resortId)) return;
  if (url) window.open(url, '_blank', 'noopener');
}

/** Back to the right-hand end of today. */
/** The day the map opens on: today when someone rode today, else the trip's last ride day. */
function homeDay(): string | null {
  if (state.today && state.days.includes(state.today)) return state.today;
  return state.days[state.days.length - 1] ?? state.today ?? null;
}

/** Showing what the map opens on: the newest trip's newest day, at now (nothing to go back to). */
export function atHome(): boolean {
  const home = pickTrip(state.trips);
  return state.viewTime === null && (!home || state.trip?.id === home.id) && state.date === homeDay();
}

/** Back to now: the trip and day the map opens on (today, or the last ride day when nobody rode today), at now. */
export function goLive() {
  if (!state.trip) { backToTrip(); return; }
  // Nobody skiing: there is no live to go to. The TV keeps its trip.
  if (!state.tv && !currentTrip()) { void goHome(); return; }
  // Looking at another trip: back to the one on today, or the newest.
  const home = pickTrip(state.trips);
  if (home && state.trip?.id !== home.id) {
    state.userPickedTrip = false;
    state.trip = null;
    void useTrip(home);
    return;
  }
  const d = homeDay();
  if (d && state.date !== d) void showDay(d);
  else {
    // Back to now: the map follows whoever is riding again.
    update({ viewTime: null, following: false, followAuto: false, followIds: [] });
    resetAutoFollow();
  }
}

let topUpTimer: number | null = null;
let toppingUp = false;
let topUpAgain = false;
/** Fetch what's new in the shown day. */
export function topUpSoon(delay = 1200) {
  if (topUpTimer !== null) return;
  topUpTimer = window.setTimeout(async () => {
    topUpTimer = null;
    if (toppingUp) { topUpAgain = true; return; }
    if (dayLoading) await dayLoading;
    const { trip, date, cursor } = state;
    if (!trip || !date) return;
    toppingUp = true;
    const req = dayReq;
    try {
      if (!cursor) {
        // The day never loaded (or was dropped): load it whole.
        await reloadDay();
        return;
      }
      const d = await api.day(trip.id, date, cursor);
      if (req === dayReq) applyDay(d, false);
    } catch (e) {
      console.warn('top up', e);
    } finally {
      toppingUp = false;
      if (topUpAgain) { topUpAgain = false; topUpSoon(); }
    }
  }, delay);
}

let snapshots = 0;
function onEvent(e: StreamEvent) {
  switch (e.type) {
    case 'snapshot': {
      if (e.server_time) state.clockSkew = e.server_time - Date.now();
      if (e.riders) { for (const r of e.riders) state.riders.set(r.id, r); }
      if (e.last_seen) { state.lastSeen.clear(); for (const ls of e.last_seen) state.lastSeen.set(ls.rider_id, ls); }
      state.spots = e.spots ?? [];
      setSkiDays(e.ski_days ?? []);
      snapshots++;
      // The group's current trip, unless the viewer picked another to look at.
      if (e.trip && !(state.lookResort && !state.trip) && !(state.mountains && state.userPickedTrip) && (!state.userPickedTrip || !state.trip || state.trip.id === e.trip.id)) {
        if (!state.trips.some((t) => t.id === e.trip!.id)) refreshTripsSoon(0);
        void useTrip(e.trip);
      }
      // After a reconnect we may have missed pings, chat and photos.
      if (snapshots > 1) { topUpSoon(300); void loadNewMessages(); }
      changed();
      break;
    }
    case 'ping': {
      const ls = e.ping;
      if (!ls) break;
      const cur = state.lastSeen.get(ls.rider_id);
      if (cur && ls.t < cur.t && ls.stale === cur.stale) break;
      state.lastSeen.set(ls.rider_id, ls);
      if (cur) moments(cur, ls);
      const f = ls.fix;
      if (f && state.trip && state.date && localDate(f.t, state.trip.resort.timezone) === state.date) {
        mergeTrack(ls.rider_id, { t: [f.t], lat: [f.lat], lon: [f.lon], alt: [f.alt ?? null], spd: [f.spd ?? null] });
      }
      changed();
      break;
    }
    case 'event': {
      const ev = e.event;
      if (!ev || !state.trip || !state.date || localDate(ev.t, state.trip.resort.timezone) !== state.date) break;
      const list = state.events.get(ev.rider_id) ?? [];
      const i = list.findIndex((x) => x.id === ev.id);
      if (i >= 0) list[i] = ev; else list.push(ev);
      list.sort((a, b) => a.t - b.t);
      state.events.set(ev.rider_id, list);
      changed();
      break;
    }
    case 'media': {
      if (e.media) { upsertMedia(e.media); changed(); }
      break;
    }
    case 'media_removed': {
      if (e.media_id) { state.media.delete(e.media_id); if (state.viewer === e.media_id) state.viewer = null; changed(); }
      break;
    }
    case 'message': {
      if (e.message) { addMessages([e.message]); changed(); }
      break;
    }
    case 'rider': {
      if (e.rider) {
        // A new answer to comparing changes the day's side by side list: read it again.
        if (state.riders.get(e.rider.id)?.compare !== e.rider.compare) topUpSoon();
        state.riders.set(e.rider.id, e.rider);
        changed();
      }
      break;
    }
    case 'resort_status': {
      if (e.resort_id && e.resort_id === state.pkg?.resort.id) void loadStatus(e.resort_id);
      break;
    }
    case 'resort': {
      // 0.9.0: a resort added from a ski area, or its full map is in: the list, and the map if it is the one shown.
      void loadResorts();
      const id = e.resort_id;
      if (id && id === state.pkg?.resort.id) {
        void api.pkg(id).then(async (pkg) => {
          if (state.pkg?.resort.id !== id || pkg.resort.package_version === state.pkg.resort.package_version) return;
          update({ pkg });
          await showResort(pkg);
        }).catch((err) => console.warn('resort package', err));
      }
      break;
    }
    case 'moment': {
      const m = e.moment;
      if (!m || !state.trip || e.trip_id !== state.trip.id || e.date !== state.date) break;
      setMoments([...state.moments.filter((x) => x.id !== m.id), m]);
      changed();
      break;
    }
    case 'spots': {
      if (e.spots) setSpots(e.spots);
      break;
    }
    case 'ski_days': {
      if (e.ski_days) setSkiDays(e.ski_days);
      break;
    }
    case 'day_updated': {
      if (state.trip && e.trip_id === state.trip.id && e.date === state.date) topUpSoon();
      // A new ride day, or a whole new trip, may have appeared.
      refreshTripsSoon();
      break;
    }
  }
}

// ---------------------------------------------------------------- moments

/** Moments already shown as a card on this device (by id), so each shows once. */
const cardShown = new Set<string>();
/** A moment this recent can still show as a card (a phone opened just after it). */
const CARD_FRESH_MS = 3 * 60_000;
/** How long a card stays up. */
const CARD_MS = 15_000;
let cardTimer: ReturnType<typeof setTimeout> | null = null;

/** When a moment that had just happened reached this device (server clock), for the live camera. */
const arrived = new Map<string, number>();
/** The camera cuts this long before a moment, so the jump or the finish is on screen. */
const CAMERA_LEAD_MS = 4_000;

/**
 * Moments for the camera: every jump, and whatever made a card. Watching live,
 * a moment is spotted a little after it happens, so the camera cuts when it
 * arrives; rewatching, it cuts just before it happened.
 */
setMomentSource((from, to) => {
  const live = showingLive();
  for (const m of state.moments) {
    if (!m.feed && m.kind !== 'air') continue;
    const at = live ? arrived.get(m.id) : m.t - CAMERA_LEAD_MS;
    if (at !== undefined && at > from && at <= to) return { key: m.id, t: m.t, ids: m.rider_ids };
  }
  return null;
});

/** The shown day's moments, whole; a new card-worthy one that just happened shows its card. */
function setMoments(list: Moment[]) {
  state.moments = [...list].sort((a, b) => a.t - b.t);
  if (state.momentCard) state.momentCard = state.moments.find((m) => m.id === state.momentCard!.id) ?? null;
  // Only live on today: rewatching or another day never pops cards.
  if (state.date !== state.today || state.viewTime !== null) {
    for (const m of state.moments) cardShown.add(m.id);
    return;
  }
  const now = serverNow();
  for (const m of state.moments) if (!arrived.has(m.id) && now - m.t <= CARD_FRESH_MS) arrived.set(m.id, now);
  const next = [...state.moments].reverse().find((m) => m.feed && !cardShown.has(m.id) && now - m.t <= CARD_FRESH_MS);
  for (const m of state.moments) cardShown.add(m.id);
  if (next) showMomentCard(next);
}

export function showMomentCard(m: Moment) {
  if (cardTimer !== null) clearTimeout(cardTimer);
  state.momentCard = m;
  changed();
  cardTimer = setTimeout(closeMomentCard, CARD_MS);
}

export function closeMomentCard() {
  if (cardTimer !== null) { clearTimeout(cardTimer); cardTimer = null; }
  if (state.momentCard) update({ momentCard: null });
}

/** Watch a moment: replay its stretch, with its rider's card when it is one rider. */
export function watchMoment(m: Moment) {
  closeMomentCard();
  const one = m.rider_ids.length === 1 && state.riders.has(m.rider_ids[0]) ? m.rider_ids[0] : null;
  update({ viewTime: m.start, selected: one, following: false, followIds: [], followAuto: false, playing: true, panel: null });
}

/** A tap on a moment alert (`/?moment=<id>`, or the service worker's message) plays it once today is on screen. */
let askedMoment: string | null = new URLSearchParams(location.search).get('moment');

export function openMoment(id: string) {
  askedMoment = id;
  playAskedMoment();
}

function playAskedMoment() {
  if (!askedMoment || !state.pkg || !state.date || state.dayLoading) return;
  const m = state.moments.find((x) => x.id === askedMoment);
  askedMoment = null;
  const q = new URLSearchParams(location.search);
  if (q.has('moment')) {
    q.delete('moment');
    const rest = q.toString();
    history.replaceState(history.state, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);
  }
  // An alert from an earlier day finds nothing here: the map just opens.
  if (m && state.date === state.today) watchMoment(m);
}

subscribe(playAskedMoment);

// ---------------------------------------------------------------- chat

export async function loadNewMessages() {
  try {
    const { messages } = await api.messages();
    addMessages(messages);
    if (messages.length < 50) state.olderMessages = false;
    changed();
  } catch (e) {
    console.warn('messages', e);
  }
}

export async function loadOlderMessages() {
  const oldest = Math.min(...[...state.messages.values()].map((m) => m.t));
  if (!isFinite(oldest)) return loadNewMessages();
  try {
    const { messages } = await api.messages(oldest);
    addMessages(messages);
    if (messages.length < 50) state.olderMessages = false;
    changed();
  } catch (e) {
    console.warn('older messages', e);
  }
}

export async function sendMessage(text: string, retry?: ChatItem) {
  const me = state.me;
  if (!me || !text.trim()) return;
  const item: ChatItem = retry ?? { id: uuid(), rider_id: me.rider.id, t: serverNow(), text: text.trim(), trip_id: state.trip?.id ?? null, pending: true };
  state.messages.set(item.id, { ...item, pending: true, failed: false });
  changed();
  try {
    const saved = await api.postMessage({ id: item.id, t: item.t, text: item.text });
    state.messages.set(saved.id, { ...saved, pending: false, failed: false });
  } catch (e) {
    console.warn('send', e);
    state.messages.set(item.id, { ...item, pending: false, failed: true });
  }
  changed();
}

// ---------------------------------------------------------------- me

export async function loadMe() {
  if (!getToken()) { update({ me: null }); return; }
  // The server's stale threshold, for replay (180 s when unknown).
  api.trackerConfig().then((c) => update({ staleAfterMs: c.tunables.stale_after_s * 1000, tunables: c.tunables }), () => {});
  try {
    const me = await api.me();
    update({ me });
    state.riders.set(me.rider.id, me.rider);
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) update({ me: null });
  }
}

/** Names in a sentence: "Ben", "Ben and Ann", "Ben, Ann and Dunk". */
function namesOf(ids: string[]): string {
  const names = ids.map((id) => state.riders.get(id)?.name).filter((n): n is string => !!n);
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const backIds: string[] = [];
let backTimer: ReturnType<typeof setTimeout> | null = null;

/** Arriving at the mountain, and getting back where they're staying (0.9.4). */
function moments(cur: LastSeen, ls: LastSeen) {
  if (ls.rider_id === state.me?.rider.id) return;
  const wasOff = cur.state === 'waiting' || !!cur.heading || !!cur.away;
  if (wasOff && ls.state === 'riding' && !ls.stale) {
    const n = namesOf([ls.rider_id]);
    if (n) toast(`${n} is here`);
  }
  if (cur.back_at == null && ls.back_at != null) {
    // People usually walk in together: one line for everyone back within a minute.
    if (!backIds.includes(ls.rider_id)) backIds.push(ls.rider_id);
    if (backTimer === null) {
      backTimer = setTimeout(() => {
        const n = namesOf(backIds.splice(0));
        backTimer = null;
        if (n) toast(`${n} ${n.includes(' and ') ? 'are' : 'is'} back`, 5000);
      }, 60_000);
    }
  }
}

/** Midnight while showing live: the new day when someone is out already, else what the map opens on. */
async function newDay() {
  try { setTrips((await api.trips()).trips); } catch (e) { console.warn('trips', e); }
  if (state.tv || currentTrip()) { if (state.today) void showDay(state.today); } else void goHome();
}

/** Left alone this long, Hesh opens fresh rather than on what was last looked at. */
const AWAY_MS = 60 * 60_000;
function openFresh() {
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (!hiddenAt || Date.now() - hiddenAt < AWAY_MS || state.tv || state.panel || state.viewer || state.phase !== 'ready') return;
    void api.trips().then(({ trips }) => { setTrips(trips); if (!showingLive() || !currentTrip()) void goHome(); }).catch(() => { if (!currentTrip()) void goHome(); });
  });
}

export async function startLive() {
  openFresh();
  const stream = new LiveStream({ onEvent, onStatus: (s) => update({ stream: s }) });
  stream.start();
  // A new token (web join, the app handing one over, Corduroy.setToken) can
  // show more: reload the shown day whole, keeping the replay time.
  onTokenChange(() => { stream.reconnectNow(); void loadMe(); void reloadDay(); void loadNewMessages(); });
  window.addEventListener('online', () => update({ online: true }));
  window.addEventListener('offline', () => update({ online: false }));
  void loadMe();
  void loadNewMessages();
  void loadResorts();

  // The stream's snapshot names the current trip; the trip list covers the
  // time before it arrives and days with no current trip.
  setPrimer(() => Promise.all([
    api.trips().then((r) => setTrips(r.trips)),
    api.resorts(),
    api.messages(),
    api.group(),
    getToken() ? api.me() : null,
    state.trip ? api.pkg(state.trip.resort.id) : null,
    state.trip && state.date ? api.day(state.trip.id, state.date) : null,
  ]));
  // A link to the TV or to a moment is about the newest trip, skiing or not.
  const asked = new URLSearchParams(location.search);
  const needsTrip = asked.has('tv') || asked.has('moment');
  const res = await keepTrying(() => api.trips(), {
    label: 'trips',
    onFail: () => {
      if (state.trip) return;
      const saved = savedTrips();
      const t = saved && pickTrip(saved);
      if (t) { state.trips = newestFirst(saved); if (needsTrip) void useTrip(t); else void goHome(); }
      else update({ phase: 'error' });
    },
  });
  if (res) setTrips(res.trips);
  if (res && !state.trip) {
    const t = pickTrip(res.trips);
    if (t && needsTrip) await useTrip(t);
    else if (t) await goHome();
    else void showEmptyState();
  }

  // Roll over to the next day at local midnight; refresh "x min ago" labels.
  setInterval(() => {
    const trip = state.trip;
    if (trip) {
      const was = state.today;
      refreshDays();
      if (was && state.today !== was && state.date === was && state.viewTime === null) void newDay();
    }
    changed();
  }, 30_000);
}
