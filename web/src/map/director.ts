// The camera director: who the map shows when nobody is steering it.
//
// It drives the map on the TV (the map's Keep skiers in view button keeps
// everyone in view instead, map/follow.ts). It prefers someone on a run over someone on a lift, and never
// shows anyone off the slopes or standing around. Riders together share one
// shot. Each shot is held long enough to enjoy: it changes when its riders
// stop riding and someone else is, never back and forth. A quiet stretch
// (nobody on a run or lift for a while) goes wide on the whole mountain.
// A moment cuts straight to its riders and holds there.
//
// This file only picks; map/follow.ts moves the camera.
import { riderNow } from '../replay';
import { showingLive } from '../derive';
import { state, viewT } from '../store';

export type Shot = { ids: string[]; wide: boolean };

type Cand = { id: string; score: number; lon: number; lat: number };
type Group = { ids: string[]; score: number };

/** Riding together: this close. Riders already in one shot stay in it until this far apart. */
const TOGETHER_M = 300;
const APART_M = 700;
/** On a run beats a lift; moving with no run or lift known sits between. */
const RUN = 3, MOVING = 2.5, LIFT = 2;

/** Live (real ms): a shot stays at least this long, and gives way to someone
 *  just as interesting after this long. */
const LIVE = { minHold: 20_000, maxHold: 150_000, quiet: 40_000, moment: 30_000 };
/** The replay runs the day many times faster: shots are shorter in real time. */
const REPLAY = { minHold: 6_000, maxHold: 25_000, quiet: 3_500, moment: 8_000 };

/** A moment: riders worth cutting to at a time (from the server, once it spots them). */
export type Moment = { key: string; t: number; ids: string[] };
let momentsBetween: (from: number, to: number) => Moment | null = () => null;
/** Where moments come from: the first one in (from, to], or null. */
export function setMomentSource(fn: (from: number, to: number) => Moment | null) { momentsBetween = fn; }

function metersApart(a: { lon: number; lat: number }, b: { lon: number; lat: number }): number {
  const dy = (b.lat - a.lat) * 111_320;
  const dx = (b.lon - a.lon) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/** Riders worth a shot right now, live: on a run, on a lift, or moving. */
function liveCands(): Cand[] {
  const out: Cand[] = [];
  for (const id of state.riders.keys()) {
    const n = riderNow(id);
    if (!n.pos || n.look !== 'riding') continue;
    const act = n.ls?.activity?.type;
    const score = act === 'run' ? RUN : act === 'lift' ? LIFT : (n.spd ?? 0) >= 2 ? MOVING : 0;
    if (score) out.push({ id, score, ...n.pos });
  }
  return out;
}

/** Riders worth a shot at the replay time: what each was on then. */
function replayCands(T: number): Cand[] {
  const out: Cand[] = [];
  for (const [id, segs] of state.segments) {
    if (!state.riders.has(id)) continue;
    const g = segs.find((x) => x.start <= T && T < x.end && (x.type === 'run' || x.type === 'lift' || x.type === 'hop'));
    if (!g) continue;
    const n = riderNow(id);
    if (!n.pos || n.look === 'away') continue;
    out.push({ id, score: g.type === 'run' ? RUN : g.type === 'hop' ? MOVING : LIFT, ...n.pos });
  }
  return out;
}

/** Riders near each other doing something make one group; its score is its best rider's. */
function groupsOf(cands: Cand[], shown: string[]): Group[] {
  const parent = cands.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  for (let i = 0; i < cands.length; i++) {
    for (let j = i + 1; j < cands.length; j++) {
      const both = shown.includes(cands[i].id) && shown.includes(cands[j].id);
      if (metersApart(cands[i], cands[j]) <= (both ? APART_M : TOGETHER_M)) parent[root(j)] = root(i);
    }
  }
  const by = new Map<number, Group>();
  cands.forEach((c, i) => {
    const r = root(i);
    const g = by.get(r) ?? by.set(r, { ids: [], score: 0 }).get(r)!;
    g.ids.push(c.id);
    g.score = Math.max(g.score, c.score);
  });
  return [...by.values()];
}

// ---------------------------------------------------------------- the pick

let cur: (Shot & { since: number; holdUntil: number }) | null = null;
/** When each rider was last on screen (real ms), so equals take turns. */
const lastShown = new Map<string, number>();
/** When the quiet started: real ms live, track ms in the replay. */
let quietSince: number | null = null;
let lastT: number | null = null;
let lastMode: 'live' | 'replay' | null = null;

/** Start over: a new day, the replay restarted, or the viewer let go. */
export function resetDirector() {
  cur = null;
  quietSince = null;
  lastT = null;
  lastMode = null;
}

function seenAt(g: Group): number {
  return Math.max(...g.ids.map((id) => lastShown.get(id) ?? 0));
}

/** Best first: score, then whoever has gone longest unseen, then the viewer's own group. */
function ranked(gs: Group[]): Group[] {
  const me = state.me?.rider.id;
  return gs.slice().sort((a, b) => b.score - a.score || seenAt(a) - seenAt(b) || Number(!!me && b.ids.includes(me)) - Number(!!me && a.ids.includes(me)));
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

/**
 * Who to show now. `null` means hold the camera where it is (nothing worth a
 * shot yet). A wide shot means the whole mountain.
 */
export function pickShot(): Shot | null {
  const live = showingLive();
  const mode = live ? 'live' : 'replay';
  const k = live ? LIVE : REPLAY;
  const now = performance.now();
  const T = viewT();
  // Jumping around the replay, or switching between live and replay: a fresh start.
  if (mode !== lastMode || (lastT !== null && (T < lastT - 1000 || T - lastT > 15 * 60_000))) resetDirector();
  lastMode = mode;
  const from = lastT ?? T;
  lastT = T;

  const gs = ranked(groupsOf(live ? liveCands() : replayCands(T), cur && !cur.wide ? cur.ids : []));
  const choose = (s: Shot, hold = 0): Shot => {
    // Someone joining or leaving the riders on screen is the same shot.
    const same = cur && cur.wide === s.wide && (s.wide || s.ids.some((id) => cur!.ids.includes(id)));
    if (!cur || !same) cur = { ...s, since: now, holdUntil: now + hold };
    else if (hold || !sameIds(cur.ids, s.ids)) cur = { ...cur, ids: s.ids, holdUntil: Math.max(cur.holdUntil, now + hold) };
    for (const id of s.ids) lastShown.set(id, now);
    return s;
  };

  // A moment: straight there, and stay a while.
  const m = T > from ? momentsBetween(from, T) : null;
  if (m) {
    const ids = m.ids.filter((id) => state.riders.has(id) && riderNow(id).pos);
    if (ids.length) return choose({ ids, wide: false }, k.moment);
  }
  if (cur && !cur.wide && now < cur.holdUntil) return choose(cur);

  const best = gs[0];
  // Quiet: nobody on a run or lift. Hold the last shot a little, then go wide.
  if (!best) {
    const clock = live ? now : T;
    quietSince ??= clock;
    if (!cur) return null; // never pull away from what the viewer opened on
    if (cur.wide) return cur;
    if (clock - quietSince < (live ? k.quiet : 3 * 60_000)) return cur;
    return choose({ ids: [], wide: true });
  }
  quietSince = null;
  if (!cur || cur.wide) return choose({ ids: best.ids, wide: false });

  const held = now - cur.since;
  // The riders on screen now, with anyone who joined them.
  const mine = gs.find((g) => g.ids.some((id) => cur!.ids.includes(id)));
  if (!mine) return choose({ ids: best.ids, wide: false });
  if (mine.score < best.score) return held >= k.minHold ? choose({ ids: best.ids, wide: false }) : choose({ ids: mine.ids, wide: false });
  // Just as good as anyone: stay, unless someone else has waited long enough for a turn.
  if (held >= k.maxHold) {
    const next = gs.find((g) => g !== mine && g.score === mine.score && seenAt(g) < cur!.since);
    if (next) return choose({ ids: next.ids, wide: false });
  }
  return choose({ ids: mine.ids, wide: false });
}
