// App state: one plain object, change listeners batched per animation frame.
import type { DayStats, Event, LastSeen, Media, Me, Message, Moment, Note, ResortPackage, ResortSummary, Rider, Segment, Track, Trip } from './api';
import type { StreamStatus } from './stream';
import type { TrackerUiState } from './nativeApp';
import type { components } from './generated/api';
import type { Highlights } from './highlights';
import type { Adding } from './addMedia';
import type { ReelOn } from './reel';
import type { ShowKind } from './reelPlan';

export type Tunables = components['schemas']['Tunables'];

export interface RiderTrack {
  t: number[];
  lat: number[];
  lon: number[];
  alt: (number | null)[];
  spd: (number | null)[];
}

export type Phase = 'loading' | 'ready' | 'no-trip' | 'error';
/**
 * What is open over the map. Map side: 'chat' (typing in the floating chat),
 * 'menu' (map menu), 'status' (runs and lifts), 'trail' (a tapped run or
 * lift), 'stop' (Done for the day?). Entry side (ui/EntryScreens.tsx):
 * 'join', 'you', 'group', 'days', 'invite', 'watch-menu', 'garmin', 'summary', 'compare', 'numbers'.
 */
export type Panel = null | 'chat' | 'menu' | 'status' | 'trail' | 'stop' | 'spot'
  // setting a ski day, and your own drive on one (ui/SkiDay.tsx)
  | 'ski-day' | 'drive'
  | 'join' | 'you' | 'group' | 'days'
  // entry screens (ui/EntryScreens.tsx)
  | 'invite' | 'watch-menu' | 'garmin' | 'summary' | 'compare' | 'scan' | 'numbers'
  // You's settings (the gear in You), and Play on a TV's two choices
  | 'settings' | 'tv-pick'
  // looking over picked photos and videos before adding them (ui/AddMedia.tsx)
  | 'add-media'
  // everyone's photos and videos from every trip (ui/Photos.tsx)
  | 'photos';

/** A run or lift tapped on the map (TrailCard). */
export interface TrailPick {
  kind: 'run' | 'lift';
  osmId: string | null;
  name: string;
  difficulty: string | null;
  /** first and last coordinate, for "Get there on" and the highlight */
  coords: [number, number][];
}

export interface ChatItem extends Message {
  /** sent from here and not confirmed yet */
  pending?: boolean;
  failed?: boolean;
}

export interface State {
  phase: Phase;
  trip: Trip | null;
  /** every trip of the group, newest first (trips build themselves from ride days) */
  trips: Trip[];
  /** the viewer picked the shown trip; the live stream doesn't switch it back */
  userPickedTrip: boolean;
  /** with no trips yet: the resorts to look around, and the one shown */
  resorts: ResortSummary[];
  lookResort: string | null;
  /** zoomed far out on all the group's mountains (map/mountains.ts): no trip, no day */
  mountains: boolean;
  /** the mountains there are drawn big, not at their real size (remembered on this device) */
  bigMountains: boolean;
  /** resort package versions kept for offline use ("resortId:version") */
  savedPackages: Set<string>;
  saving: string | null;
  /** the mountain's look: picked, and shown (Snow when there is no imagery).
   *  'flat' is the Trail map: snow, woods, runs and lifts, no shading. */
  mapLook: 'snow' | 'flat' | 'satellite';
  lookShown: 'snow' | 'flat' | 'satellite';
  /** 3D terrain wanted (when the package has terrain) */
  want3d: boolean;
  /** the shown resort's run and lift status, as last shared (contract 0.7) */
  resortStatus: import('./api').ResortStatus | null;
  /** a package not saved automatically (mobile data): offered with its size */
  offerSave: string | null;
  pkg: ResortPackage | null;
  /** the day being shown (resort-local date) */
  date: string | null;
  /** today in the resort's zone */
  today: string | null;
  days: string[];
  cursor: string | null;
  dayLoading: boolean;
  riders: Map<string, Rider>;
  lastSeen: Map<string, LastSeen>;
  /** the group's named places (0.9.25); none for a watcher */
  spots: import('./api').Spot[];
  /** who is going skiing, where and when (0.9.32); none for a watcher */
  skiDays: import('./api').SkiDay[];
  /** the one being set or changed (panel 'ski-day') */
  skiDayEdit: (import('./api').SkiDay & { isNew: boolean }) | null;
  /** the place being added or changed (panel 'spot') */
  spotEdit: (import('./api').Spot & { isNew: boolean }) | null;
  tracks: Map<string, RiderTrack>;
  stats: Map<string, DayStats>;
  segments: Map<string, Segment[]>;
  events: Map<string, Event[]>;
  media: Map<string, Media>;
  /**
   * The shown day's moments (contract 0.9.8), in time order: the whole day,
   * from the day and the live stream. Each has `t` (the instant), `start` and
   * `end` (the stretch worth replaying), `rider_ids`, `kind`, `lat`/`lon` and
   * `place`. For the camera (cut to a moment), the Everyone timeline's marks
   * and the TV; `feed` ones are the cards (`momentCard`).
   */
  moments: Moment[];
  /** the shown day's "did something new" notes (contract 0.9.20), in time order */
  notes: Note[];
  /** the moment card showing now (a `feed` moment that just happened), if any */
  momentCard: Moment | null;
  messages: Map<string, ChatItem>;
  olderMessages: boolean;
  chatReadT: number;
  me: Me | null;
  /** my new picture, shown at once while the server's copy catches up */
  localAvatar: { riderId: string; url: string } | null;
  stream: StreamStatus;
  online: boolean;
  /** server clock minus local clock, ms */
  clockSkew: number;
  /** no ping for this long means stale (tunables.stale_after_s) */
  staleAfterMs: number;
  /** null: live (the right-hand end of today). Otherwise the replay time. */
  viewTime: number | null;
  selected: string | null;
  following: boolean;
  /** "Follow riders" on: the camera picks who to show by itself (remembered on this device). */
  autoCamera: boolean;
  /** TV view: full screen, no controls, the day plays by itself (tv.ts). */
  tv: boolean;
  /** What the TV shows: whoever is riding and the highlights when nobody is ('live'), or only the highlights. */
  /** TV: on all day (lazy), or highlights playing (tvShow), which then go on in lazy mode. */
  tvMode: 'lazy' | 'highlights';
  tvShow: ShowKind;
  panel: Panel;
  /** Inside the app: a big screen's sign-in code waiting for "Sign in on the other screen?" */
  approveLink: string | null;
  viewer: string | null;
  toast: string | null;
  /** Photos and videos added by hand, on their way (addMedia.ts). */
  adding: Adding | null;
  /** inside the Android app: the tracker's state, from window.Corduroy.onTrackerState */
  tracker: TrackerUiState | null;
  /** the server's tunables (battery levels, fix rates), when known */
  tunables: Tunables | null;
  /** riders the camera follows (one rider, or a group tapped on the map) */
  followIds: string[];
  /** the camera is following on its own (whoever is out riding), not because the viewer asked */
  followAuto: boolean;
  /** a run or lift tapped on the map */
  trail: TrailPick | null;
  /** closed runs hidden on the map (remembered on this device) */
  hideClosed: boolean;
  /** replay is playing */
  playing: boolean;
  /** Looking back: the history (everyone's rows and the fine slider) is open over the day slider. */
  history: boolean;
  /** the day's highlights, playing or just played (highlights.ts) */
  highlights: Highlights | null;
  /** the TV's show: the beat on screen (reel.ts), null when it isn't playing */
  reel: ReelOn | null;
  /** recording cards already acknowledged ("Got it", "OK"), by key */
  dismissed: Set<string>;
  /** bumps when tracks change other than by new points at the end (redraw all) */
  tracksRev: number;
  /** bumps when live points were appended (redraw only the recent tail) */
  tailRev: number;
}

function readNum(key: string): number {
  try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; }
}

export const state: State = {
  phase: 'loading',
  trip: null,
  trips: [],
  userPickedTrip: false,
  resorts: [],
  lookResort: null,
  mountains: false,
  bigMountains: (() => { try { return localStorage.getItem('corduroy.bigMountains') !== '0'; } catch { return true; } })(),
  savedPackages: new Set(),
  saving: null,
  offerSave: null,
  resortStatus: null,
  // Snow unless this person picked another look in the map menu.
  mapLook: (() => { try { const v = localStorage.getItem('corduroy.mapLook'); return v === 'satellite' || v === 'flat' ? v : 'snow'; } catch { return 'snow'; } })(),
  lookShown: 'snow',
  want3d: (() => { try { return localStorage.getItem('corduroy.3d') !== '0'; } catch { return true; } })(),
  pkg: null,
  date: null,
  today: null,
  days: [],
  cursor: null,
  dayLoading: false,
  riders: new Map(),
  lastSeen: new Map(),
  spots: [],
  spotEdit: null,
  skiDays: [],
  skiDayEdit: null,
  tracks: new Map(),
  stats: new Map(),
  segments: new Map(),
  events: new Map(),
  media: new Map(),
  moments: [],
  notes: [],
  momentCard: null,
  messages: new Map(),
  olderMessages: true,
  chatReadT: readNum('corduroy.chatRead'),
  me: null,
  localAvatar: null,
  stream: 'connecting',
  online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  clockSkew: 0,
  staleAfterMs: 180_000,
  viewTime: null,
  selected: null,
  tv: false,
  tvMode: 'lazy',
  tvShow: { kind: 'trip' },
  autoCamera: (() => { try { return localStorage.getItem('corduroy.autoCamera') === '1'; } catch { return false; } })(),
  following: false,
  panel: null,
  approveLink: null,
  viewer: null,
  toast: null,
  adding: null,
  tracker: null,
  tunables: null,
  followIds: [],
  followAuto: false,
  trail: null,
  hideClosed: (() => { try { return localStorage.getItem('corduroy.hideClosed') === '1'; } catch { return false; } })(),
  playing: false,
  history: false,
  highlights: null,
  reel: null,
  dismissed: new Set(),
  tracksRev: 0,
  tailRev: 0,
};

/** Told after every change, once a frame at most. `clockOnly`: nothing but
 *  the replay time moved since last time (a playing replay, every frame). */
type Listener = (clockOnly: boolean) => void;
const listeners = new Set<Listener>();
let scheduled = false;
let clockOnly = true;

export function subscribe(f: Listener): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

function flushSoon() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    const onlyClock = clockOnly;
    clockOnly = true;
    listeners.forEach((f) => f(onlyClock));
  });
}

export function changed() {
  clockOnly = false;
  flushSoon();
}

export function update(patch: Partial<State>) {
  Object.assign(state, patch);
  for (const k in patch) if (k !== 'viewTime') { clockOnly = false; break; }
  flushSoon();
}

export const serverNow = () => Date.now() + state.clockSkew;

/** The picture to show for a rider (my just-picked one first). */
export function avatarOf(r: { id: string; avatar_url?: string | null }): string | null {
  if (state.localAvatar && state.localAvatar.riderId === r.id) return state.localAvatar.url;
  return r.avatar_url ?? null;
}

/** The moment the map shows: now when live, else the replay time. */
export const viewT = () => state.viewTime ?? serverNow();
export const isLive = () => state.viewTime === null;

export function markChatRead() {
  const t = Math.max(serverNow(), ...[...state.messages.values()].map((m) => m.t));
  state.chatReadT = t;
  try { localStorage.setItem('corduroy.chatRead', String(t)); } catch { /* fine */ }
  changed();
}

let toastTimer: number | null = null;
export function toast(text: string, ms = 3500) {
  update({ toast: text });
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => update({ toast: null }), ms);
}

/** Merge points into a rider's track, keeping it sorted by time with no repeats. */
export function mergeTrack(riderId: string, inc: Pick<Track, 't' | 'lat' | 'lon' | 'alt' | 'spd'>) {
  if (!inc.t.length) return;
  let cur = state.tracks.get(riderId);
  if (!cur) {
    cur = { t: [], lat: [], lon: [], alt: [], spd: [] };
    state.tracks.set(riderId, cur);
  }
  const last = cur.t.length ? cur.t[cur.t.length - 1] : -Infinity;
  const fresh = cur.t.length === 0;
  if (inc.t.length === 1 && inc.t[0] === last) {
    // The same fix again (a repeated ping): refresh it in place.
    const i = cur.t.length - 1;
    cur.lat[i] = inc.lat[0]; cur.lon[i] = inc.lon[0]; cur.alt[i] = inc.alt[0] ?? cur.alt[i]; cur.spd[i] = inc.spd[0] ?? cur.spd[i];
    state.tailRev++;
    return;
  }
  if (inc.t[0] > last) {
    // Common case: new points after the end.
    for (let i = 0; i < inc.t.length; i++) {
      if (i > 0 && inc.t[i] <= inc.t[i - 1]) continue;
      cur.t.push(inc.t[i]); cur.lat.push(inc.lat[i]); cur.lon.push(inc.lon[i]);
      cur.alt.push(inc.alt[i] ?? null); cur.spd.push(inc.spd[i] ?? null);
    }
  } else {
    const byT = new Map<number, number>();
    const rows: [number, number, number, number | null, number | null][] = [];
    for (let i = 0; i < cur.t.length; i++) { byT.set(cur.t[i], rows.length); rows.push([cur.t[i], cur.lat[i], cur.lon[i], cur.alt[i], cur.spd[i]]); }
    for (let i = 0; i < inc.t.length; i++) {
      const row: [number, number, number, number | null, number | null] = [inc.t[i], inc.lat[i], inc.lon[i], inc.alt[i] ?? null, inc.spd[i] ?? null];
      const at = byT.get(inc.t[i]);
      if (at !== undefined) rows[at] = row; // later data for the same instant wins
      else { byT.set(inc.t[i], rows.length); rows.push(row); }
    }
    rows.sort((a, b) => a[0] - b[0]);
    cur.t = rows.map((r) => r[0]); cur.lat = rows.map((r) => r[1]); cur.lon = rows.map((r) => r[2]);
    cur.alt = rows.map((r) => r[3]); cur.spd = rows.map((r) => r[4]);
    state.tracksRev++;
    return;
  }
  // Appended at the end: only the tail needs drawing.
  if (fresh) state.tracksRev++;
  else state.tailRev++;
}
