// The TV's show, planned: what the trip so far has worth putting on a big
// screen, and the running order (reel.ts plays it). Like the replay at the
// end of a race game: the day plays in order, fast through the dull parts,
// and each thing worth seeing comes up where and when it happened.
//
// What counts, most important first (Aaron's brief, "TV update"):
//  1. A learner's firsts: first chairlift, first run from the top of a lift,
//     first green, blue or black; and anything a parent noted as new.
//  2. Longest run yet; all the way down without stopping.
//  3. Everyone on one run, or the whole group on one lift.
//  4. Photos, in time order.
//  5. Someone who skis a lot taking a learner down the same run again and again.
//  7. New terrain this trip ("First black run this trip").
//  8. A personal best air or speed, once per person per day, never a learner's.
// 11. Met up, only with a photo, and only when one of them is off a lift.
// Never: falls, two people's numbers side by side, leaderboards or "most
// runs", a short day, a learner's top speed, lift rides on repeat.
//
// Everything here works from days as the server sends them, so the phone
// can list the same things ("On the TV" on a day's page) and hide them.
import type { Day, Media, Message, Rider, Segment, Track } from './api';
import { baseLiftFeatures, baseRunFeatures } from './map/status';
import { dayName } from './time';
import { fmt } from './ui/format';

// ---------------------------------------------------------------- one place for timings

/** Every rate, length and threshold the show uses. */
export const REEL = {
  /** Lifts' time-lapse: never faster than this (track ms per real ms). */
  maxRate: 30,
  /**
   * A run plays from its top at a speed you can follow: about runTargetMs on
   * screen, between minCruise and maxCruise times real speed. Only a run longer
   * than runMaxMs even at maxCruise starts partway down.
   */
  runTargetMs: 30_000,
  runMaxMs: 50_000,
  minCruise: 4,
  maxCruise: 10,
  /** How quickly a replay eases into and out of the part that matters (real ms). */
  easeMs: 800,
  /** Before a replay rolls: the camera settles, then holds this long. */
  settleMs: 1_200,
  /** After a replay ends: the rider stays at the bottom this long. */
  holdMs: 2_500,
  /** The part that matters plays at 1x for this long: the last seconds to the bottom, say. */
  keyMs: 3_000,
  /** Big air: 1x from this long before takeoff, the time in the air at airRate. */
  airLeadMs: 2_000,
  airRate: 0.5,
  /** A learner's first chairlift: a time-lapse this long (real ms), at most maxRate. */
  lapseMs: 8_000,
  // Card lengths (real ms).
  openerMs: 8_000,
  tripMs: 5_000,
  dayCardMs: 4_000,
  photoMs: 12_000,
  /** A video plays to its end, up to this long. */
  videoMaxMs: 60_000,
  chatMs: 9_000,
  personMs: 5_000,
  drawMs: 6_000,
  dayEndMs: 5_000,
  riddenMs: 10_000,
  firstsMs: 6_000,
  closerMs: 5_000,
  noteMs: 6_000,
  /** One day's highlights: up to this many moments, photos and messages. */
  dayMoments: 12,
  dayPhotos: 15,
  dayChats: 4,
  /** Whole trip: each day gets this many. */
  tripMoments: 4,
  tripPhotos: 3,
  tripChats: 1,
  /** Left on all day: the day's moments, a few at a time. */
  lazyMoments: 5,
  lazyPhotos: 4,
  lazyChats: 2,
  /** Something shown less than this long ago waits for the next loops when there is something else. */
  noRepeatMs: 30 * 60_000,
  /** A run "from the top": at least this share of the lift's climb back down, ending near a lift's bottom. */
  fromTopShare: 0.8,
  liftBottomM: 150,
  /** The whole group on one lift: everyone boarding within this long. */
  oneLiftMs: 60_000,
  /** Fixes further apart than this on average: too sparse to replay. */
  sparseGapMs: 8_000,
  /** Longest yet: beats the trip's best by this share. */
  longerBy: 1.1,
  /** Fastest yet: beats the trip's best by this much (m/s). */
  fasterBy: 0.5,
  /** Someone who skis a lot with a learner: this many laps of one run together. */
  tookDownLaps: 2,
  /** A rider's day this short gets no card of its own; a group day this short is left out. */
  shortDayRuns: 3,
  /** Met up: a photo by either of them within this long. */
  metPhotoMs: 5 * 60_000,
  /** Chat quotes: at least this many characters. */
  chatMinChars: 12,
} as const;

// ---------------------------------------------------------------- what the show can put up

/** A replay: the stretch, and the parts that matter (played slowly). */
export interface Play {
  start: number;
  end: number;
  /** Track-time windows at their own rate; everything else ramps up to maxRate between them. */
  keys: Array<{ a: number; b: number; rate: number }>;
  /** A time-lapse at this one rate instead (a lift). */
  lapse?: number;
  /** Away from the keys, this many times real speed (fit sets it; maxRate without). */
  cruise?: number;
  riders: string[];
}

export type ItemKind =
  | 'chair' | 'from_top' | 'first_color' | 'note'
  | 'longest' | 'nonstop'
  | 'all_run' | 'all_lift'
  | 'took_down'
  | 'new_terrain'
  | 'best_air' | 'best_speed'
  | 'met_up';

export interface ReelItem {
  /** Stays the same from one plan to the next: what "hide from TV" stores. */
  key: string;
  kind: ItemKind;
  prio: number;
  date: string;
  t: number;
  riders: string[];
  /** The tag over the name: "First chairlift", "Longest run yet". */
  what: string;
  /** The run or lift, by name, when there is one. */
  place: string | null;
  /** One big number, when the thing is a number (one person's, never two). */
  big: { n: string; unit: string } | null;
  /** A first (balance gives these extra time; the firsts card lists them). */
  first: boolean;
  /** The day card's headline when this is the day's best: "Leo rode a chairlift for the first time". */
  sentence: string;
  play: Play | null;
  /** Mapped trails to mark while it plays. */
  trails: string[];
  /** A run down several trails: when it got onto each, so the name on screen follows the rider. */
  legs?: Array<{ start: number; name: string }>;
  /** Met up: the photo that shows it. */
  photo?: Media;
}

export interface DayPlan {
  date: string;
  /** 1 for the trip's first ride day. */
  n: number;
  day: Day;
  /** Everything worth showing, most important first. */
  items: ReelItem[];
  photos: Media[];
  chats: Message[];
  /** Riders out that day (a run or more). */
  out: string[];
  runs: number;
  vertical: number;
  /** Each rider's card: their best bit and their runs. */
  cards: Map<string, { line: string; runs: string; dayCount: number | null }>;
  /** Too little riding to show. */
  short: boolean;
}

export interface TripPlan {
  days: DayPlan[];
  runs: number;
  vertical: number;
  /** Mapped runs ridden this trip, and how many the resort has (by name). */
  ridden: { names: Set<string>; osm: Set<string>; total: number };
  firsts: ReelItem[];
  riders: Map<string, Rider>;
}

// ---------------------------------------------------------------- small helpers

type Color = 'green' | 'blue' | 'black';
const COLOR: Record<string, Color> = { novice: 'green', easy: 'green', intermediate: 'blue', advanced: 'black', expert: 'black' };
const COLOR_RANK: Record<Color, number> = { green: 1, blue: 2, black: 3 };
/** Lifts that count as a chairlift for a learner's first. */
const CHAIRS = new Set(['chair_lift', 'mixed_lift']);

/** The hardest color of the trails a run went down. */
function colorOf(g: Segment): Color | null {
  let best: Color | null = g.difficulty ? COLOR[g.difficulty] ?? null : null;
  for (const tr of g.trails ?? []) {
    const c = tr.difficulty ? COLOR[tr.difficulty] : undefined;
    if (c && (!best || COLOR_RANK[c] > COLOR_RANK[best])) best = c;
  }
  return best;
}

const learner = (r: Rider | undefined) => r?.level === 'first_time' || r?.level === 'a_few_times';
/** Firsts that are firsts ever: only for someone out for the first time. */
const lifetime = (r: Rider | undefined) => r?.level === 'first_time';

function meters(a: [number, number], b: [number, number]): number {
  const dy = (b[1] - a[1]) * 111_320;
  const dx = (b[0] - a[0]) * 111_320 * Math.cos((a[1] * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

function idx(ts: number[], t: number): number {
  let lo = 0, hi = ts.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (ts[m] < t) lo = m + 1; else hi = m; }
  return lo;
}

function posAt(tr: Track | undefined, t: number): [number, number] | null {
  if (!tr?.t.length) return null;
  const i = idx(tr.t, t);
  return [tr.lon[i], tr.lat[i]];
}

/** Too few fixes on this stretch to replay it well. */
function sparse(tr: Track | undefined, a: number, b: number): boolean {
  if (!tr?.t.length) return true;
  const n = idx(tr.t, b) - idx(tr.t, a);
  return n < 3 || (b - a) / n > REEL.sparseGapMs;
}

/** When a rider was fastest on a stretch, from their track. */
function fastestAt(tr: Track | undefined, a: number, b: number): number | null {
  if (!tr?.t.length) return null;
  let best = -1, at: number | null = null;
  for (let i = idx(tr.t, a); i < tr.t.length && tr.t[i] <= b; i++) {
    const v = tr.spd[i];
    if (v != null && v > best) { best = v; at = tr.t[i]; }
  }
  return at;
}

let liftCache: { bottoms: [number, number][]; kind: Map<string, string> } | null = null;
let liftCacheFrom: unknown = null;
/** Where the shown resort's lifts start, and what kind each is. */
function liftInfo() {
  const feats = baseLiftFeatures();
  if (liftCache && liftCacheFrom === feats) return liftCache;
  const bottoms: [number, number][] = [];
  const kind = new Map<string, string>();
  for (const f of feats) {
    const id = String(f.properties?.osm_id ?? '');
    if (id) kind.set(id, String(f.properties?.aerialway ?? ''));
    if (f.geometry?.type === 'LineString' && f.geometry.coordinates.length > 1) bottoms.push(f.geometry.coordinates[0] as [number, number]);
  }
  liftCacheFrom = feats;
  liftCache = { bottoms, kind };
  return liftCache;
}

/** The resort's runs by name (downhill pistes with a name). */
export function resortRunNames(): Set<string> {
  const out = new Set<string>();
  for (const f of baseRunFeatures()) {
    const p = f.properties ?? {};
    const type = p['piste:type'];
    if (typeof p.name === 'string' && p.name && (!type || type === 'downhill')) out.add(p.name);
  }
  return out;
}

const nameOf = (riders: Map<string, Rider>, id: string) => riders.get(id)?.name ?? 'Someone';
/** "Ben", "Ben and Sam", "Ben, Sam and Leo". */
export function namesOf(riders: Map<string, Rider>, ids: string[]): string {
  const n = ids.map((id) => nameOf(riders, id));
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

/** The run's name for the screen: its trail, or the first trail of a run down several. */
function placeOf(g: Segment): string | null {
  return g.trails?.find((x) => x.name)?.name ?? g.name ?? null;
}

const legsOf = (g: Segment) => (g.trails ?? []).filter((x) => x.name).map((x) => ({ start: x.start, name: x.name! }));
const trailIds = (g: Segment) => [...new Set([...(g.trails ?? []).map((x) => x.osm_id), g.osm_id].filter((x): x is string => !!x))];

// ---------------------------------------------------------------- the plays

/** A run, played fast to its last few seconds, which play at 1x. */
function playToBottom(riders: string[], start: number, end: number): Play {
  return { start, end, keys: [{ a: Math.max(start, end - REEL.keyMs), b: end, rate: 1 }], riders };
}

/** A run, with the moment at t played at 1x. */
function playAround(riders: string[], start: number, end: number, t: number): Play {
  const a = Math.max(start, t - REEL.keyMs / 2), b = Math.min(end, t + REEL.keyMs / 2);
  return { start, end, keys: [{ a, b, rate: 1 }], riders };
}

/** A lift as a time-lapse: its last part, ending at the top. */
function lapseOf(riders: string[], g: Segment): Play {
  const span = Math.min(g.end - g.start, REEL.lapseMs * REEL.maxRate);
  const rate = Math.max(1, Math.min(REEL.maxRate, span / REEL.lapseMs));
  return { start: g.end - span, end: g.end, keys: [], lapse: rate, riders };
}

/** How fast the replay goes at track time T (track ms per real ms). */
export function rateAt(p: Play, T: number): number {
  if (p.lapse) return p.lapse;
  let r: number = p.cruise ?? REEL.maxRate;
  for (const k of p.keys) {
    if (T >= k.a && T <= k.b) return k.rate;
    // Easing in and out: the closer to the part that matters, the slower.
    const d = T < k.a ? k.a - T : T - k.b;
    r = Math.min(r, k.rate + d / REEL.easeMs);
  }
  return Math.max(0.1, r);
}

/** How long a play takes on screen (real ms). */
export function playMs(p: Play): number {
  let T = p.start, ms = 0;
  const dt = 1000 / 30;
  while (T < p.end && ms < 120_000) { T += rateAt(p, T) * dt; ms += dt; }
  return ms;
}

/**
 * From the top at a speed you can follow: the whole run in about runTargetMs.
 * Only a very long run starts partway down, so it stays under runMaxMs.
 */
export function fit(p: Play): Play {
  if (p.lapse || !p.keys.length) return p;
  const lastKey = p.keys[p.keys.length - 1];
  // After the last key: a couple of seconds' ease out, no more.
  const end = Math.min(p.end, lastKey.b + REEL.easeMs * 6);
  const cruise = Math.max(REEL.minCruise, Math.min(REEL.maxCruise, (end - p.start) / REEL.runTargetMs));
  const out = { ...p, end, cruise };
  if (playMs(out) <= REEL.runMaxMs) return out;
  let lo = out.start, hi = p.keys[0].a;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (playMs({ ...out, start: mid }) > REEL.runMaxMs) lo = mid; else hi = mid;
  }
  return { ...out, start: Math.round(hi) };
}

// ---------------------------------------------------------------- planning the trip

interface Hist {
  colors: Set<Color>;
  chair: boolean;
  fromTop: boolean;
  nonstop: boolean;
  maxDrop: number;
  maxSpeed: number;
  maxAir: number;
  days: number;
}

/**
 * Everything the trip so far has worth showing, day by day in order. `days`
 * are the trip's ride days as fetched, oldest first.
 */
export function planTrip(days: Day[], riders: Map<string, Rider>, today: string | null): TripPlan {
  const hist = new Map<string, Hist>();
  const h = (id: string) => hist.get(id) ?? hist.set(id, { colors: new Set(), chair: false, fromTop: false, nonstop: false, maxDrop: 0, maxSpeed: 0, maxAir: 0, days: 0 }).get(id)!;
  const lifts = liftInfo();
  const plans: DayPlan[] = [];
  const ridden = { names: new Set<string>(), osm: new Set<string>(), total: resortRunNames().size };
  let tripRuns = 0, tripVertical = 0;
  let n = 0;
  for (const day of days) {
    for (const r of day.riders) if (!riders.has(r.id)) riders.set(r.id, r);
    const date = day.date;
    const segsOf = new Map<string, Segment[]>();
    for (const g of day.segments) (segsOf.get(g.rider_id) ?? segsOf.set(g.rider_id, []).get(g.rider_id)!).push(g);
    for (const l of segsOf.values()) l.sort((a, b) => a.start - b.start);
    const trackOf = new Map(day.tracks.map((t) => [t.rider_id, t]));
    const items: ReelItem[] = [];
    const out = [...segsOf.entries()].filter(([id, l]) => riders.has(id) && l.some((g) => g.type === 'run')).map(([id]) => id);
    const runs = day.stats.reduce((a, s) => a + s.run_count, 0);
    const vertical = day.stats.reduce((a, s) => a + s.vertical_m, 0);
    if (!out.length) continue;
    n++;
    tripRuns += runs;
    tripVertical += vertical;
    const cards = new Map<string, { line: string; runs: string; dayCount: number | null }>();
    const bestOf = new Map<string, ReelItem>();
    for (const id of out) {
      const r = riders.get(id);
      const who = nameOf(riders, id);
      const H = h(id);
      H.days++;
      const tr = trackOf.get(id);
      const segs = segsOf.get(id) ?? [];
      let prevLift: Segment | null = null;
            let longest: ReelItem | null = null, fastest: ReelItem | null = null;
      for (const g of segs) {
        if (g.type === 'lift') {
          const kind = g.osm_id ? lifts.kind.get(g.osm_id) : undefined;
          if (lifetime(r) && !H.chair && kind && CHAIRS.has(kind)) {
            H.chair = true;
            items.push({
              key: `chair:${id}`, kind: 'chair', prio: 1, date, t: g.start, riders: [id], what: 'First chairlift', place: g.name ?? null,
              big: null, first: true, sentence: `${who} rode a chairlift for the first time`, play: lapseOf([id], g), trails: [],
            });
          }
          prevLift = g;
          continue;
        }
        if (g.type !== 'run') continue;
        for (const x of g.trails ?? []) { if (x.name) ridden.names.add(x.name); if (x.osm_id) ridden.osm.add(x.osm_id); }
        if (!g.trails?.length && g.name) ridden.names.add(g.name);
        const place = placeOf(g);
        const color = colorOf(g);
        const end = posAt(tr, g.end);
        const fromTop = !!prevLift && prevLift.vertical_m > 20 && g.vertical_m >= REEL.fromTopShare * prevLift.vertical_m
          && !!end && lifts.bottoms.some((b) => meters(b, end) <= REEL.liftBottomM);
        prevLift = null;
        const thin = sparse(tr, g.start, g.end);
        const base = { date, riders: [id], place, big: null, trails: trailIds(g), legs: legsOf(g) };
        if (lifetime(r)) {
          if (fromTop && !H.fromTop && !thin) {
            items.push({ ...base, key: `from_top:${id}`, kind: 'from_top', prio: 1, t: g.end, what: 'First run from the top of the lift', first: true,
              sentence: `${who} rode all the way down from the top for the first time`, play: fit(playToBottom([id], g.start, g.end)) });
          }
          if (color && !H.colors.has(color)) {
            items.push({ ...base, key: `first_${color}:${id}`, kind: 'first_color', prio: 1, t: g.end, what: `First ${color} run`, first: true,
              sentence: `${who} rode a ${color} run for the first time`, play: thin ? null : fit(playToBottom([id], g.start, g.end)) });
          }
        } else if (r?.level !== 'lots' && n > 1 && color && color !== 'green' && !H.colors.has(color) && !(color === 'blue' && H.colors.has('black'))) {
          items.push({ ...base, key: `new_${color}:${id}`, kind: 'new_terrain', prio: 7, t: g.end, what: `First ${color} run this trip`, first: false,
            sentence: `${who} rode a ${color} run for the first time this trip`, play: thin ? null : fit(playToBottom([id], g.start, g.end)) });
        }
        if (color) H.colors.add(color);
        if (fromTop) H.fromTop = true;
        if (!thin) {
          if (learner(r) && fromTop && g.stops && g.stops.length === 0 && !H.nonstop) {
            H.nonstop = true;
            items.push({ ...base, key: `nonstop:${id}`, kind: 'nonstop', prio: 2, t: g.end, what: 'All the way down without stopping', first: false,
              sentence: `${who} went all the way down without stopping`, play: fit(playToBottom([id], g.start, g.end)) });
          }
          if (n > 1 && H.maxDrop > 0 && g.vertical_m > H.maxDrop * REEL.longerBy) {
            longest = { ...base, key: `longest:${id}:${g.start}`, kind: 'longest', prio: 2, t: g.end, what: 'Longest run yet', first: false,
              big: split(fmt.height(g.vertical_m), 'drop'), sentence: `${who}'s longest run yet`, play: fit(playToBottom([id], g.start, g.end)) };
          }
          if (!learner(r) && H.maxSpeed > 0 && n > 1 && g.top_speed_mps > H.maxSpeed + REEL.fasterBy) {
            const at = fastestAt(tr, g.start, g.end) ?? g.end;
            fastest = { ...base, key: `speed:${id}:${g.start}`, kind: 'best_speed', prio: 8, t: at, what: 'Fastest yet', first: false,
              big: split(fmt.speed(g.top_speed_mps)), sentence: `${who}'s fastest run yet`, play: fit(playAround([id], g.start, g.end, at)) };
          }
        }
        H.maxDrop = Math.max(H.maxDrop, g.vertical_m);
        H.maxSpeed = Math.max(H.maxSpeed, g.top_speed_mps);
      }
      if (longest) items.push(longest);
      // A personal best air or speed: once per person per day, never a learner's.
      let best: ReelItem | null = null;
      if (!learner(r)) {
        for (const m of day.moments ?? []) {
          if (m.kind !== 'air' || m.rider_ids[0] !== id || !m.value || m.value <= H.maxAir) continue;
          const run = segs.find((g) => g.type === 'run' && g.start <= m.t && m.t <= g.end);
          if (!run || sparse(tr, run.start, run.end)) continue;
          const air = m.value;
          H.maxAir = air;
          best = {
            key: `air:${m.id}`, kind: 'best_air', prio: 8, date, t: m.t, riders: [id], place: placeOf(run), trails: trailIds(run),
            what: n > 1 ? 'Biggest air yet' : 'Big air', first: false, big: split(fmt.air(air), 'in the air'), sentence: `${who}'s biggest air yet`,
            play: fit({ start: run.start, end: run.end, riders: [id], keys: [{ a: m.t - REEL.airLeadMs, b: m.t, rate: 1 }, { a: m.t, b: m.t + air, rate: REEL.airRate }, { a: m.t + air, b: m.t + air + 1000, rate: 1 }] }),
          };
        }
      }
      if (!best) best = fastest;
      if (best) items.push(best);
      // Their card for the day.
      const mine = items.filter((x) => x.riders.length === 1 && x.riders[0] === id).sort((a, b) => a.prio - b.prio);
      if (mine[0]) bestOf.set(id, mine[0]);
      const laps = new Map<string, number>();
      for (const g of segs) if (g.type === 'run') { const p = placeOf(g); if (p) laps.set(p, (laps.get(p) ?? 0) + 1); }
      const fav = [...laps.entries()].sort((a, b) => b[1] - a[1])[0];
      const runsLine = fav && fav[1] >= 2 ? `Rode ${fav[0]} ${fav[1] === 2 ? 'twice' : `${fav[1]} times`}`
        : [...laps.keys()].slice(0, 3).join(', ');
      // "Longest run yet: 2,048 ft drop on Ski School Ledges", never a heading on its own.
      const top = mine[0];
      const topLine = top ? [top.kind === 'note' ? `${top.what}` : top.what, top.big ? `: ${top.big.n} ${top.big.unit}` : '', top.place && top.kind !== 'note' ? ` on ${top.place}` : ''].join('') : '';
      const dayCount = lifetime(r) && H.days >= 3 ? H.days : null;
      const nRuns = segs.filter((g) => g.type === 'run').length;
      if (nRuns >= REEL.shortDayRuns) cards.set(id, { line: topLine, runs: runsLine, dayCount });
    }

    // Together: everyone on one run.
    if (out.length >= 2) {
      const runsBy = out.flatMap((id) => (segsOf.get(id) ?? []).filter((g) => g.type === 'run' && g.osm_id).map((g) => ({ id, g })));
      let done = false;
      for (const a of runsBy) {
        if (done) break;
        const same = runsBy.filter((b) => b.g.osm_id === a.g.osm_id && b.g.start < a.g.end && a.g.start < b.g.end);
        const ids = [...new Set(same.map((x) => x.id))];
        if (ids.length !== out.length) continue;
        done = true;
        const start = Math.min(...same.map((x) => x.g.start)), end = Math.max(...same.map((x) => x.g.end));
        const thin = same.some((x) => sparse(trackOf.get(x.id), x.g.start, x.g.end));
        items.push({
          key: `all_run:${date}:${a.g.osm_id}:${start}`, kind: 'all_run', prio: 3, date, t: end, riders: ids, place: placeOf(a.g), big: null,
          what: out.length === 2 ? 'Together' : 'Everyone on one run', first: false, trails: trailIds(a.g), legs: legsOf(a.g),
          sentence: out.length === 2 ? `${namesOf(riders, ids)} rode ${placeOf(a.g) ?? 'a run'} together` : `Everyone rode ${placeOf(a.g) ?? 'one run'} together`,
          play: thin ? null : fit(playToBottom(ids, start, end)),
        });
      }
      if (!done && out.length >= 3) {
        // The whole group on one lift, boarding within a minute.
        const liftsBy = out.flatMap((id) => (segsOf.get(id) ?? []).filter((g) => g.type === 'lift' && g.osm_id).map((g) => ({ id, g })));
        for (const a of liftsBy) {
          const same = liftsBy.filter((b) => b.g.osm_id === a.g.osm_id && Math.abs(b.g.start - a.g.start) <= REEL.oneLiftMs);
          const ids = [...new Set(same.map((x) => x.id))];
          if (ids.length !== out.length) continue;
          const last = same.reduce((x, y) => (y.g.end > x.g.end ? y : x)).g;
          items.push({
            key: `all_lift:${date}:${a.g.osm_id}:${a.g.start}`, kind: 'all_lift', prio: 3, date, t: a.g.start, riders: ids, place: a.g.name ?? null, big: null,
            what: 'Everyone on one lift', first: false, trails: [], sentence: `Everyone rode ${a.g.name ?? 'one lift'} together`,
            play: lapseOf(ids, { ...last, start: Math.min(...same.map((x) => x.g.start)) }),
          });
          break;
        }
      }
      // Someone who skis a lot taking a learner down the same run, again and again.
      for (const x of out) {
        if (riders.get(x)?.level !== 'lots') continue;
        for (const y of out) {
          if (!learner(riders.get(y))) continue;
          const laps = new Map<string, Array<{ a: Segment; b: Segment }>>();
          for (const a of segsOf.get(x) ?? []) {
            if (a.type !== 'run' || !a.osm_id) continue;
            const b = (segsOf.get(y) ?? []).find((g) => g.type === 'run' && g.osm_id === a.osm_id && g.start < a.end && a.start < g.end);
            if (b) (laps.get(a.osm_id) ?? laps.set(a.osm_id, []).get(a.osm_id)!).push({ a, b });
          }
          const top = [...laps.values()].sort((p, q) => q.length - p.length)[0];
          if (!top || top.length < REEL.tookDownLaps) continue;
          const lap = top[top.length - 1];
          const place = placeOf(lap.b) ?? 'the same run';
          const start = Math.min(lap.a.start, lap.b.start), end = Math.max(lap.a.end, lap.b.end);
          items.push({
            key: `took:${date}:${x}:${y}`, kind: 'took_down', prio: 5, date, t: end, riders: [x, y], place, big: null, first: false, trails: trailIds(lap.b), legs: legsOf(lap.b),
            what: `${top.length} times down ${place}`, sentence: `${nameOf(riders, x)} took ${nameOf(riders, y)} down ${place} ${top.length} times`,
            play: sparse(trackOf.get(y), lap.b.start, lap.b.end) ? null : fit(playToBottom([x, y], start, end)),
          });
        }
      }
    }

    // Photos: in time order. Videos show as a still.
    const photos = [...day.media].filter((m) => riders.has(m.rider_id) && !!m.preview_url).sort((a, b) => a.taken_at - b.taken_at);
    // Met up: only with a photo, and only when one of the two is off a lift.
    for (const m of day.moments ?? []) {
      if (m.kind !== 'met_up' || m.rider_ids.length < 2) continue;
      const onLift = (id: string) => (segsOf.get(id) ?? []).some((g) => g.type === 'lift' && g.start <= m.t && m.t <= g.end);
      if (m.rider_ids.every(onLift)) continue;
      const photo = photos.find((p) => m.rider_ids.includes(p.rider_id) && Math.abs(p.taken_at - m.t) <= REEL.metPhotoMs);
      if (!photo) continue;
      items.push({
        key: `met:${m.id}`, kind: 'met_up', prio: 11, date, t: m.t, riders: m.rider_ids, place: m.place, big: null, first: false, trails: [],
        what: 'Met up', sentence: `${namesOf(riders, m.rider_ids)} met up`, play: null, photo,
      });
    }
    // "Did something new": a parent's note shows as a first.
    for (const note of day.notes ?? []) {
      if (!riders.has(note.rider_id)) continue;
      const who = nameOf(riders, note.rider_id);
      const run = (segsOf.get(note.rider_id) ?? []).find((g) => g.type === 'run' && g.start <= note.t && note.t <= g.end + 5 * 60_000);
      items.push({
        key: note.id, kind: 'note', prio: 1, date, t: note.t, riders: [note.rider_id], place: run ? placeOf(run) : null, big: null, first: true,
        trails: run ? trailIds(run) : [], what: note.text, sentence: `${who}: ${note.text}`,
        play: run && !sparse(trackOf.get(note.rider_id), run.start, run.end) ? fit(playToBottom([note.rider_id], run.start, run.end)) : null,
      });
    }
    // Chat: real sentences, not "ok".
    const chats = day.messages.filter((m) => riders.has(m.rider_id) && m.text.trim().length >= REEL.chatMinChars && m.text.length <= 140);
    merge(items, riders);
    items.sort((a, b) => a.prio - b.prio || a.t - b.t);
    for (const [id, c] of cards) if (!c.line && bestOf.get(id)) c.line = bestOf.get(id)!.what;
    plans.push({ date, n, day, items, photos, chats, out, runs, vertical, cards, short: runs < REEL.shortDayRuns });
  }
  void today;
  const firsts = plans.flatMap((p) => p.items.filter((x) => x.first));
  return { days: plans, runs: tripRuns, vertical: tripVertical, ridden, firsts, riders };
}

/**
 * The same thing to several people on one run at once (three "longest run
 * yet" down Ski School Ledges together) is one item with all of them, and
 * then no number: never two people's numbers on one screen.
 */
function merge(items: ReelItem[], riders: Map<string, Rider>) {
  const MERGE = new Set<ItemKind>(['longest', 'nonstop', 'new_terrain', 'first_color', 'from_top', 'best_speed']);
  for (let a = 0; a < items.length; a++) {
    const x = items[a];
    if (!MERGE.has(x.kind) || !x.play) continue;
    for (let b = items.length - 1; b > a; b--) {
      const y = items[b];
      if (y.kind !== x.kind || y.what !== x.what || !y.play || y.place !== x.place) continue;
      if (y.play.start >= x.play.end || x.play.start >= y.play.end) continue;
      x.riders = [...x.riders, ...y.riders];
      x.key = `${x.key}+${y.riders.join('+')}`;
      x.play = { ...x.play, start: Math.min(x.play.start, y.play.start), end: Math.max(x.play.end, y.play.end), riders: [...x.play.riders, ...y.play.riders] };
      x.big = null;
      items.splice(b, 1);
    }
    if (x.riders.length > 1) {
      const who = namesOf(riders, x.riders);
      x.sentence = x.kind === 'longest' ? `${who}: longest run yet` : `${who}: ${x.what.charAt(0).toLowerCase()}${x.what.slice(1)}`;
    }
  }
}

/** "1,200 ft" and a word after it: { n: "1,200", unit: "ft drop" }. */
function split(text: string, word = ''): { n: string; unit: string } {
  const m = /^([\d.,]+)\s*(.*)$/.exec(text);
  const unit = m ? m[2] : '';
  return m ? { n: m[1], unit: word ? `${unit} ${word}` : unit } : { n: text, unit: word };
}

// ---------------------------------------------------------------- the running order

export type Beat =
  | { kind: 'opener'; ms: number }
  | { kind: 'trip'; ms: number }
  | { kind: 'day'; date: string; ms: number; n: number; headline: string | null }
  | { kind: 'moment'; date: string; ms: number; item: ReelItem }
  | { kind: 'photo'; date: string; ms: number; media: Media; item: ReelItem | null }
  | { kind: 'chat'; date: string; ms: number; message: Message }
  | { kind: 'person'; date: string; ms: number; rider: string }
  | { kind: 'draw'; date: string; ms: number }
  | { kind: 'dayend'; date: string; ms: number }
  | { kind: 'ridden'; ms: number }
  | { kind: 'firsts'; ms: number }
  | { kind: 'closer'; ms: number; text: string };

/** What a beat shows, for "no repeat" and hiding. */
export function beatKey(b: Beat): string | null {
  if (b.kind === 'moment') return b.item.key;
  if (b.kind === 'photo') return b.media.id;
  if (b.kind === 'chat') return b.message.id;
  return null;
}

/** Choose a day's moments: most important first, about the same for each person, a little extra for a first. */
export function pickItems(p: DayPlan, slots: number, hidden: Set<string>, shownAt: Map<string, number>, now: number): ReelItem[] {
  const fresh = (x: ReelItem) => now - (shownAt.get(x.key) ?? -Infinity) > REEL.noRepeatMs;
  const cands = p.items.filter((x) => !hidden.has(x.key) && x.kind !== 'met_up')
    .sort((a, b) => Number(fresh(b)) - Number(fresh(a)) || a.prio - b.prio || (shownAt.get(a.key) ?? 0) - (shownAt.get(b.key) ?? 0) || a.t - b.t);
  const people = Math.max(1, p.out.length);
  const cap = Math.max(1, Math.ceil(slots / people));
  const count = new Map<string, number>();
  const chosen: ReelItem[] = [];
  for (const pass of [0, 1]) {
    for (const c of cands) {
      if (chosen.length >= slots) break;
      if (chosen.includes(c)) continue;
      // One run plays once, under its most important title (first from the top and first green, say).
      if (c.play && chosen.some((x) => x.play && x.play.start < c.play!.end && c.play!.start < x.play.end && x.riders.some((id) => c.riders.includes(id)))) continue;
      if (c.riders.length === 1) {
        const id = c.riders[0];
        // The strongest rider gets no more than about everyone else; a first gets a little extra.
        const limit = cap + (c.first ? 1 : 0) + pass;
        if ((count.get(id) ?? 0) >= limit) continue;
        count.set(id, (count.get(id) ?? 0) + 1);
      }
      chosen.push(c);
    }
  }
  return chosen.sort((a, b) => a.t - b.t);
}

/** Photos for a day: near its moments first, then spread over the day. */
function pickPhotos(p: DayPlan, chosen: ReelItem[], n: number, hidden: Set<string>, shownAt: Map<string, number>, now: number): Media[] {
  const near = (m: Media) => chosen.some((x) => Math.abs(x.t - m.taken_at) < 15 * 60_000) ? 0 : 1;
  const fresh = (m: Media) => (now - (shownAt.get(m.id) ?? -Infinity) > REEL.noRepeatMs ? 0 : 1);
  return p.photos.filter((m) => !hidden.has(m.id))
    .sort((a, b) => fresh(a) - fresh(b) || near(a) - near(b) || (shownAt.get(a.id) ?? 0) - (shownAt.get(b.id) ?? 0) || a.taken_at - b.taken_at)
    .slice(0, n).sort((a, b) => a.taken_at - b.taken_at);
}

/** A photo stays up photoMs; a video plays through (a long one stops at videoMaxMs). */
function mediaMs(m: Media): number {
  if (m.kind !== 'video' || !m.original_url || !m.duration_ms) return REEL.photoMs;
  return Math.max(REEL.photoMs, Math.min(REEL.videoMaxMs, m.duration_ms + 1_500));
}

/** A moment on screen: the camera settles, the replay, the rider held at the bottom. */
export function beatMs(item: ReelItem): number {
  if (!item.play) return REEL.noteMs;
  return REEL.settleMs + 1_500 + Math.max(4_000, playMs(item.play)) + REEL.holdMs;
}

/** What the TV plays: one day's highlights, the whole trip's, or a day left on all day. */
export type ShowKind = { kind: 'day'; date: string } | { kind: 'trip' } | { kind: 'lazy'; date: string };

type ScriptOpts = { hidden: Set<string>; shownAt: Map<string, number>; now: number; today: string | null; tripOver: boolean; more: boolean; resort: string };

/** One day in time order: its card, moments, photos and messages, then everyone's day. */
function dayBeats(d: DayPlan, o: ScriptOpts, n: { moments: number; photos: number; chats: number; full: boolean; card: boolean }): Beat[] {
  const out: Beat[] = [];
  const chosen = pickItems(d, n.moments, o.hidden, o.shownAt, o.now);
  const headline = chosen.length ? [...chosen].sort((a, b) => a.prio - b.prio)[0].sentence : null;
  if (n.card) out.push({ kind: 'day', date: d.date, ms: REEL.dayCardMs, n: d.n, headline });
  const photos = pickPhotos(d, chosen, n.photos, o.hidden, o.shownAt, o.now);
  const met = d.items.filter((x) => x.kind === 'met_up' && x.photo && !o.hidden.has(x.key));
  const chats = d.chats.filter((m) => !o.hidden.has(m.id)).sort((a, b) => b.text.length - a.text.length).slice(0, n.chats);
  // In time order: moments, photos (a met-up photo says so), chat.
  const timed: Array<{ t: number; b: Beat }> = [];
  for (const x of chosen) timed.push({ t: x.t, b: { kind: 'moment', date: d.date, ms: beatMs(x), item: x } });
  for (const m of photos) timed.push({ t: m.taken_at, b: { kind: 'photo', date: d.date, ms: mediaMs(m), media: m, item: met.find((x) => x.photo?.id === m.id) ?? null } });
  for (const m of chats) timed.push({ t: m.t, b: { kind: 'chat', date: d.date, ms: REEL.chatMs, message: m } });
  timed.sort((a, b) => a.t - b.t);
  out.push(...timed.map((x) => x.b));
  if (n.full) {
    for (const id of d.out) if (d.cards.has(id)) out.push({ kind: 'person', date: d.date, ms: REEL.personMs, rider: id });
    out.push({ kind: 'draw', date: d.date, ms: REEL.drawMs });
  }
  // Each day ends on the whole group.
  out.push({ kind: 'dayend', date: d.date, ms: REEL.dayEndMs });
  return out;
}

/**
 * What the TV plays, start to end.
 * - One day: its card, everything worth seeing in the order it happened, each
 *   rider's day, the day drawn start to finish, and its totals.
 * - Whole trip: the opener, each day with fewer of its moments, then
 *   everything ridden, the firsts and the closer.
 * - Left on all day: a few of the day's moments, photos and messages, and its
 *   totals (played over and over, a different few each time).
 */
export function buildScript(plan: TripPlan, show: ShowKind, o: ScriptOpts): Beat[] {
  if (show.kind !== 'trip') {
    const d = plan.days.find((x) => x.date === show.date) ?? (show.kind === 'lazy' ? plan.days[plan.days.length - 1] : undefined);
    if (!d || o.hidden.has(`day:${d.date}`)) return [];
    return show.kind === 'day'
      ? dayBeats(d, o, { moments: REEL.dayMoments, photos: REEL.dayPhotos, chats: REEL.dayChats, full: true, card: true })
      : dayBeats(d, o, { moments: REEL.lazyMoments, photos: REEL.lazyPhotos, chats: REEL.lazyChats, full: false, card: false });
  }
  const days = plan.days.filter((d) => !o.hidden.has(`day:${d.date}`) && !d.short);
  if (!days.length) return [];
  const beats: Beat[] = [{ kind: 'opener', ms: REEL.openerMs }];
  if (days.length >= 2) beats.push({ kind: 'trip', ms: REEL.tripMs });
  for (const d of days) beats.push(...dayBeats(d, o, { moments: REEL.tripMoments, photos: REEL.tripPhotos, chats: REEL.tripChats, full: false, card: true }));
  beats.push({ kind: 'ridden', ms: REEL.riddenMs });
  if (plan.firsts.some((x) => !o.hidden.has(x.key) && !o.hidden.has(`day:${x.date}`))) beats.push({ kind: 'firsts', ms: REEL.firstsMs });
  beats.push({ kind: 'closer', ms: REEL.closerMs, text: o.more ? 'More tomorrow' : o.tripOver ? `That was ${o.resort}` : `That's ${o.resort}` });
  return beats;
}

/** "Thursday". */
export function weekday(date: string): string {
  return new Intl.DateTimeFormat(undefined, { weekday: 'long', timeZone: 'UTC' }).format(Date.parse(date + 'T12:00:00Z'));
}

/** "Dec 3 to 6 · 4 days" for the opener. */
export function tripLine(plan: TripPlan, today: string | null, range: (a: string, b: string, t?: string | null) => string): string {
  const ds = plan.days.map((d) => d.date);
  if (!ds.length) return '';
  const n = ds.length;
  return `${range(ds[0], ds[n - 1], today)} · ${n} ${n === 1 ? 'day' : 'days'}`;
}

/** For lists on the phone: an item in a few words. */
export function itemLine(plan: TripPlan, x: ReelItem): string {
  if (x.kind === 'note') return `${namesOf(plan.riders, x.riders)}: ${x.what}`;
  if (x.kind === 'all_run' || x.kind === 'all_lift' || x.kind === 'took_down' || x.kind === 'met_up') return x.sentence;
  return `${namesOf(plan.riders, x.riders)} · ${x.what}${x.place ? ` · ${x.place}` : ''}`;
}

export { dayName };
