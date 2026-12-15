// Run and lift status shared by riders (contract 0.7.0): names from the
// resort's own status page are matched to the map's runs and lifts.
import type { DB } from './db.js';
import { haversine } from './geo.js';
import type { S } from './contract.js';
import type { ResortFeatures } from './processing/index.js';
import { findLinks } from './status-links.js';
import { localDate } from './time.js';
import { Shapes } from './status-shapes.js';

export type ResortStatusIn = S['ResortStatusIn'];
export type ResortStatus = S['ResortStatus'];

/**
 * Words that only say what kind of lift or run it is ("Express", "Platter",
 * "Bowl", "Run"). Dropped only in the last, loosest pass.
 */
const KIND_WORDS = new Set(['express', 'lift', 'chair', 'chairlift', 'quad', 'six', 'platter', 'tbar', 't', 'bar', 'carpet', 'surface', 'the', 'run', 'bowl', 'hi', 'speed', 'pack']);
/** Segment words some maps put in front ("Lower Lion's Way") and status pages after ("Lionsway - Lower"). */
const SEGMENT_PREFIX = /^(upper|lower|middle|east|west|north|south)\s+/i;

const ONES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const TENS: Record<string, string> = { twenty: '2', thirty: '3', forty: '4', fifty: '5', sixty: '6', seventy: '7', eighty: '8', ninety: '9' };

/** "Ninety-Nine 90" = "9990", "Mid-Mtn" = "Mid-Mountain". */
function plain(ws: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < ws.length; i++) {
    const one = TENS[ws[i]] ? ONES.indexOf(ws[i + 1]) : -1;
    if (one >= 0) { out.push(TENS[ws[i]] + (one + 1)); i++; } else out.push(ws[i] === 'mtn' ? 'mountain' : ws[i]);
  }
  return out;
}

function words(name: string): string[] {
  return plain(name
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // accents: "Cafe" = "Caf\u00e9"
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/#\s*\d+\b/g, ' ') // "#38"
    .replace(/\bno\.?\s*\d+\b/g, ' ') // "No. 4"
    .replace(/['\u2019`]/g, '') // apostrophes join: "Earl's" = "Earls"
    .split(/[^a-z0-9]+/)
    .filter(Boolean));
}

/** "Homerun (Lower)" reads as "Homerun - Lower", and "Homerun (Full)" as "Homerun". */
const unbracket = (name: string) => name.replace(/\s*\(full\)\s*$/i, '').replace(/\s+\(([^()]+)\)\s*$/, ' - $1');

/** The name without its segment: " - Upper" or " - Race Trail" after, "Lower " before. */
function base(name: string): string {
  const i = name.lastIndexOf(' - ');
  return (i > 0 ? name.slice(0, i) : name).replace(SEGMENT_PREFIX, '');
}

// Keys drop spaces too, so "Cut Off" = "Cutoff" and "Lion's Way" = "Lionsway".
const key = (ws: string[]) => ws.join('');
export const fullKey = (name: string) => key(words(name));
export const baseKey = (name: string) => key(words(base(name)));
export const looseKey = (name: string) => key(words(base(name)).filter((w) => !KIND_WORDS.has(w)));

interface Named { osm_id: string; name: string }

/** The segment part of a name ("Lower" in "X - Lower" or "Lower X"), or "". */
function segment(name: string): string {
  const i = name.lastIndexOf(' - ');
  if (i > 0) return key(words(name.slice(i + 3)));
  const m = SEGMENT_PREFIX.exec(name);
  return m ? key(words(m[1])) : '';
}

/**
 * Matches status names to map features, strictest rule first. A segment
 * ("X - Upper") maps to that segment, else to the whole run "X"; a whole
 * name maps to all of its segments. A segment never maps to a sibling
 * ("X - Lower"): that is different terrain.
 */
export class NameMatcher {
  private exact = new Map<string, string[]>();
  private bySegment = new Map<string, string[]>();
  private whole = new Map<string, string[]>();
  private allSegments = new Map<string, string[]>();
  private looseSegment = new Map<string, string[]>();
  private looseWhole = new Map<string, string[]>();
  private looseAll = new Map<string, string[]>();

  constructor(features: Named[]) {
    const add = (m: Map<string, string[]>, k: string, id: string) => {
      if (!k || k.startsWith('|')) return;
      const list = m.get(k) ?? [];
      if (!list.includes(id)) list.push(id);
      m.set(k, list);
    };
    for (const f of features) {
      const seg = segment(f.name);
      add(this.exact, fullKey(f.name), f.osm_id);
      if (seg) {
        add(this.bySegment, `${baseKey(f.name)}|${seg}`, f.osm_id);
        add(this.allSegments, baseKey(f.name), f.osm_id);
        add(this.looseSegment, `${looseKey(f.name)}|${seg}`, f.osm_id);
        add(this.looseAll, looseKey(f.name), f.osm_id);
      } else {
        add(this.whole, fullKey(f.name), f.osm_id);
        add(this.looseWhole, looseKey(f.name), f.osm_id);
      }
    }
  }

  match(asWritten: string): string[] {
    const name = unbracket(asWritten);
    const seg = segment(name);
    const found = seg
      ? this.exact.get(fullKey(name)) ?? // "Avanti - Lower" = "Avanti - Lower"
        this.bySegment.get(`${baseKey(name)}|${seg}`) ?? // "Lionsway - Lower" = "Lower Lion's Way"
        this.whole.get(baseKey(name)) ?? // "Avanti - Upper" -> the whole "Avanti"
        this.looseSegment.get(`${looseKey(name)}|${seg}`) ??
        this.looseWhole.get(looseKey(name)) // "Ruder's - Lower" -> "Ruder's Run"
      : this.exact.get(fullKey(name)) ?? // "Lover's Leap" = "Lovers Leap"
        this.allSegments.get(fullKey(name)) ?? // "Avanti" -> every "Avanti - X"
        this.looseWhole.get(looseKey(name)) ?? // "Earl's Express #38" -> "Earl's Express Lift"
        this.looseAll.get(looseKey(name));
    return (found ?? []).slice();
  }
}

function named(fc: GeoJSON.FeatureCollection | undefined): Named[] {
  const out: Named[] = [];
  for (const f of fc?.features ?? []) {
    const p = (f.properties ?? {}) as { osm_id?: unknown; name?: unknown };
    if (typeof p.osm_id === 'string' && typeof p.name === 'string' && p.name.trim()) out.push({ osm_id: p.osm_id, name: p.name });
  }
  return out;
}

type Matched = Pick<ResortStatus, 'lifts' | 'runs' | 'area_closed' | 'links'>;

/** Status entries with the map features they name, and what the map shows closed besides. */
/** `tracks`: riders' runs at the resort that day ([lon, lat] points), for the links (0.9.21). */
export function matchStatus(input: ResortStatusIn, features: ResortFeatures | null, tracks: number[][][] = []): Matched {
  const lifts = new NameMatcher(named(features?.lifts));
  const runs = new NameMatcher(named(features?.runs));
  const out: Matched = {
    lifts: input.lifts.map((l) => ({ ...l, osm_ids: lifts.match(l.name) })),
    runs: input.runs.map((r) => ({ ...r, osm_ids: runs.match(r.name) })),
  };
  if (!features) return out;
  byNumber(out.lifts, features.lifts);
  nearMisses(out.lifts, named(features.lifts));
  shorterNames(out.lifts, named(features.lifts));
  nearMisses(out.runs, named(features.runs));
  splitParts(out.runs, features.runs);
  const shapes = new Shapes([features.runs, features.lifts]);
  loneOfAKind(out.lifts, features.lifts, shapes);
  out.area_closed = areaClosed(out, features, shapes);
  out.links = links(out, features, tracks);
  return out;
}

/** Short closed stretches between open runs (0.9.21), read the way every client reads the status. */
function links(m: Matched, features: ResortFeatures, tracks: number[][][]): NonNullable<ResortStatus['links']> {
  const open = new Set<string>();
  const closed = new Set<string>();
  for (const r of m.runs) for (const id of r.osm_ids) (r.open ? open : closed).add(id);
  for (const id of open) closed.delete(id);
  for (const id of m.area_closed?.runs ?? []) if (!open.has(id)) closed.add(id);
  // A lift named by several entries takes the most open; any of them running makes it run.
  const running = new Set<string>();
  for (const l of m.lifts) if (l.status === 'open' || l.status === 'hold' || l.status === 'scheduled') for (const id of l.osm_ids) running.add(id);
  const bottoms: number[][] = [];
  for (const f of features.lifts.features) {
    if (!running.has(String(f.properties?.osm_id)) || f.geometry?.type !== 'LineString') continue;
    bottoms.push(f.geometry.coordinates[0]);
  }
  return findLinks(features.runs, open, closed, bottoms, tracks);
}

// ------------------------------------------------------------ lifts by number

/** The lift number in a status name: "Gopher Hill #12" -> "12". */
function numberOf(name: string): string | null {
  const m = /#\s*(\d+)\b/.exec(name) ?? /\bno\.?\s*(\d+)\b/i.exec(name);
  return m ? String(Number(m[1])) : null;
}

/**
 * Lifts the names left unmatched, by their number: "Thunder Cat Carpet #35"
 * is the map's "Surface Lift" with ref 35. Only when one lift (in one or more
 * pieces, all with the same name) has that number and no other entry has
 * named it already.
 */
function byNumber(lifts: Array<{ name: string; osm_ids: string[] }>, fc: GeoJSON.FeatureCollection) {
  const claimed = new Set(lifts.flatMap((l) => l.osm_ids));
  const byRef = new Map<string, Array<{ id: string; name: string }>>();
  for (const f of fc.features) {
    const p = (f.properties ?? {}) as { osm_id?: unknown; ref?: unknown; name?: unknown };
    if (typeof p.osm_id !== 'string' || (typeof p.ref !== 'string' && typeof p.ref !== 'number')) continue;
    for (const r of String(p.ref).split(';')) {
      const k = /^\s*\d+\s*$/.test(r) ? String(Number(r)) : null;
      if (k) (byRef.get(k) ?? byRef.set(k, []).get(k)!).push({ id: p.osm_id, name: typeof p.name === 'string' ? p.name : '' });
    }
  }
  const numbers = lifts.map((l) => numberOf(l.name));
  for (const [i, l] of lifts.entries()) {
    const n = numbers[i];
    if (l.osm_ids.length || !n || numbers.filter((x) => x === n).length > 1) continue;
    const found = byRef.get(n) ?? [];
    if (!found.length || new Set(found.map((x) => x.name)).size > 1 || found.some((x) => claimed.has(x.id))) continue;
    l.osm_ids = found.map((x) => x.id);
    for (const x of found) claimed.add(x.id);
  }
}

// ------------------------------------------------------------ one letter off

/** Edit distance, stopping early past `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      low = Math.min(low, cur[j]);
    }
    if (low > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * A name one letter off from a map name nobody else took ("Mil Creek Road"
 * for "Mill Creek Road"): only names of eight letters or more, and only when
 * exactly one map name is that close.
 */
function nearMisses(entries: Array<{ name: string; osm_ids: string[] }>, features: Named[]) {
  const claimed = new Set(entries.flatMap((e) => e.osm_ids));
  const free = new Map<string, string[]>();
  for (const f of features) {
    if (claimed.has(f.osm_id)) continue;
    const k = fullKey(f.name);
    if (k.length >= 8) (free.get(k) ?? free.set(k, []).get(k)!).push(f.osm_id);
  }
  for (const e of entries) {
    if (e.osm_ids.length) continue;
    const k = fullKey(e.name);
    if (k.length < 8) continue;
    const close = [...free.keys()].filter((fk) => editDistance(k, fk, 1) <= 1);
    if (close.length !== 1) continue;
    e.osm_ids = free.get(close[0])!.slice();
    free.delete(close[0]);
  }
}

// ------------------------------------------------------------ a longer name for the same lift

/**
 * Lifts one side names more fully: "Skyway Gondola" is the map's "Canyons
 * Village Skyway", and "Quicksilver CV Side" and "Quicksilver MV Side" are
 * both its "Quicksilver Gondola". All the words of one name are in the other,
 * kinds of lift aside, and only one lift nobody else named fits.
 */
function shorterNames(lifts: Array<{ name: string; osm_ids: string[] }>, features: Named[]) {
  const claimed = new Set(lifts.flatMap((l) => l.osm_ids));
  const own = (name: string) => words(name).filter((w) => !KIND_WORDS.has(w) && !KIND_OF_WORD[w]);
  const free = new Map<string, { ws: string[]; ids: string[] }>();
  for (const f of features) {
    if (claimed.has(f.osm_id)) continue;
    const ws = own(f.name);
    if (!ws.some((w) => w.length >= 4)) continue;
    const k = key(ws);
    (free.get(k) ?? free.set(k, { ws, ids: [] }).get(k)!).ids.push(f.osm_id);
  }
  const within = (a: string[], b: string[]) => a.every((w) => b.includes(w));
  for (const l of lifts) {
    if (l.osm_ids.length) continue;
    const ws = own(l.name);
    if (!ws.some((w) => w.length >= 4)) continue;
    const fits = [...free.values()].filter((f) => within(ws, f.ws) || within(f.ws, ws));
    if (fits.length === 1) l.osm_ids = fits[0].ids.slice();
  }
}

// ------------------------------------------------------------ the one left in an area

/** What kind of lift a name says it is, or null when it doesn't say. */
const KIND_OF_WORD: Record<string, string> = {
  carpet: 'carpet', platter: 'drag', poma: 'drag', tbar: 'drag', jbar: 'drag', rope: 'drag', tow: 'drag',
  gondola: 'gondola', tram: 'gondola', chair: 'chair', chairlift: 'chair', express: 'chair', quad: 'chair', triple: 'chair', double: 'chair', six: 'chair',
};
const KIND_OF_AERIALWAY: Record<string, string> = {
  magic_carpet: 'carpet', platter: 'drag', 't-bar': 'drag', 'j-bar': 'drag', drag_lift: 'drag', rope_tow: 'drag',
  gondola: 'gondola', cable_car: 'gondola', mixed_lift: 'chair', chair_lift: 'chair',
};
function kindOfName(name: string): string | null {
  for (const w of words(name.replace(/\b([tj])-bar\b/gi, '$1bar'))) if (KIND_OF_WORD[w]) return KIND_OF_WORD[w];
  return null;
}

/** A map lift with no name of its own: none, a number, or only kind words ("Surface Lift"). */
function unnamed(name: unknown): boolean {
  return typeof name !== 'string' || !name.trim() || /^\s*#?\d+\s*$/.test(name) || !looseKey(name);
}

/** Farthest a lift can be from the nearest lift the page and map agree on, to count as in that lift's area. */
const AREA_REACH_M = 1500;

/**
 * Lifts still unmatched on both sides, area by area: a lift on the page pairs
 * with an unnamed map lift when, in that area, each is the only one the other
 * could be (same kind, or the page's name doesn't say). A map lift's area is
 * the page area of the nearest lift already matched.
 */
function loneOfAKind(lifts: ResortStatus['lifts'], fc: GeoJSON.FeatureCollection, shapes: Shapes) {
  const claimed = new Map<string, string | undefined>(); // map lift -> its page area
  for (const l of lifts) for (const id of l.osm_ids) claimed.set(id, l.area);
  if (!claimed.size) return;
  const free: Array<{ id: string; kind: string | null; area: string }> = [];
  for (const f of fc.features) {
    const p = (f.properties ?? {}) as { osm_id?: unknown; name?: unknown; aerialway?: unknown };
    if (typeof p.osm_id !== 'string' || claimed.has(p.osm_id) || !unnamed(p.name)) continue;
    let best = Infinity, area: string | undefined;
    for (const [id, a] of claimed) {
      const d = shapes.distance(p.osm_id, id, Math.min(best, AREA_REACH_M));
      if (d < best) { best = d; area = a; }
    }
    if (area === undefined || best > AREA_REACH_M) continue;
    free.push({ id: p.osm_id, kind: typeof p.aerialway === 'string' ? KIND_OF_AERIALWAY[p.aerialway] ?? null : null, area });
  }
  const fits = (k: string | null, m: { kind: string | null }) => !k || !m.kind || k === m.kind;
  for (let changed = true; changed;) {
    changed = false;
    for (const l of lifts) {
      if (l.osm_ids.length || !l.area) continue;
      const k = kindOfName(l.name);
      const maps = free.filter((m) => m.area === l.area && fits(k, m));
      if (maps.length !== 1) continue;
      const rivals = lifts.filter((o) => o !== l && !o.osm_ids.length && o.area === l.area && fits(kindOfName(o.name), maps[0]));
      if (rivals.length) continue;
      l.osm_ids = [maps[0].id];
      free.splice(free.indexOf(maps[0]), 1);
      changed = true;
    }
  }
}

// ------------------------------------------------------------ what the page leaves out

/** How close a matched run or lift must be to speak for one the page leaves out. */
const NEAR_M = 100;

/**
 * Runs and lifts no entry names, in a part of the mountain the page says is
 * shut: everything matched within NEAR_M of them is closed, and so is
 * everything the page lists in those areas. Bowls, glades and unnamed
 * connectors there are closed too; anything near something open is left as
 * it is.
 */
function areaClosed(m: Matched, features: ResortFeatures, shapes: Shapes): NonNullable<ResortStatus['area_closed']> {
  // Per area: is anything open there?
  const openArea = new Map<string, boolean>();
  const mark = (area: string | undefined, open: boolean) => { if (area) openArea.set(area, (openArea.get(area) ?? false) || open); };
  for (const r of m.runs) mark(r.area, r.open);
  for (const l of m.lifts) mark(l.area, l.status !== 'closed');
  // Per matched feature: open if any entry naming it is, and the areas of those entries.
  const state = new Map<string, { open: boolean; areas: Set<string | undefined> }>();
  const note = (id: string, open: boolean, area: string | undefined) => {
    const s = state.get(id) ?? state.set(id, { open: false, areas: new Set() }).get(id)!;
    s.open ||= open;
    s.areas.add(area);
  };
  for (const r of m.runs) for (const id of r.osm_ids) note(id, r.open, r.area);
  for (const l of m.lifts) for (const id of l.osm_ids) note(id, l.status !== 'closed', l.area);
  const shut = (id: string): boolean => {
    let any = false;
    for (const [other, s] of state) {
      if (shapes.distance(id, other, NEAR_M) > NEAR_M) continue;
      if (s.open) return false;
      for (const a of s.areas) if (a !== undefined && openArea.get(a) !== false) return false;
      any = true;
    }
    return any;
  };
  const left = (fc: GeoJSON.FeatureCollection) => fc.features
    .map((f) => f.properties?.osm_id)
    .filter((id): id is string => typeof id === 'string' && !state.has(id));
  return {
    runs: [...new Set(left(features.runs))].filter(shut),
    lifts: [...new Set(left(features.lifts))].filter(shut),
  };
}

// ------------------------------------------------------------ parts of one run

/** Where a part sits on its run, top (0) to bottom (2): "Upper Middle" is 0.5. */
const POSITION: Record<string, number> = { upper: 0, top: 0, middle: 1, mid: 1, lower: 2, bottom: 2 };
function position(name: string): number | undefined {
  const i = name.lastIndexOf(' - ');
  const m = i > 0 ? null : SEGMENT_PREFIX.exec(name);
  const ws = i > 0 ? words(name.slice(i + 3)) : m ? [m[1].toLowerCase()] : [];
  if (!ws.length || ws.some((w) => POSITION[w] === undefined)) return undefined;
  return ws.reduce((s, w) => s + POSITION[w], 0) / ws.length;
}

export interface Piece { id: string; coords: number[][]; len: number }

const dist = (a: number[], b: number[]) => haversine(a[1], a[0], b[1], b[0]);

function pieceOf(f: GeoJSON.Feature): Piece | null {
  if (f.geometry?.type !== 'LineString' || f.geometry.coordinates.length < 2) return null;
  const coords = f.geometry.coordinates;
  let len = 0;
  for (let i = 1; i < coords.length; i++) len += dist(coords[i - 1], coords[i]);
  return { id: String(f.properties?.osm_id), coords, len };
}

/**
 * A run's pieces in order from its top to its bottom: the chain with the
 * smallest gaps between one piece's end and the next one's start, turned so
 * that most of it (by length) runs the way it was drawn (OSM draws pistes
 * downhill). Null when the pieces are too far apart to be one run.
 */
export function orderPieces(pieces: Piece[]): Piece[] | null {
  const n = pieces.length;
  if (n < 2 || n > 40) return null;
  const end = (p: Piece, flip: boolean) => (flip ? p.coords[0] : p.coords[p.coords.length - 1]);
  const start = (p: Piece, flip: boolean) => (flip ? p.coords[p.coords.length - 1] : p.coords[0]);
  let best: { chain: Array<[number, boolean]>; gap: number } | null = null;
  for (let h = 0; h < n; h++) {
    for (const hf of [false, true]) {
      const used = new Set([h]);
      const chain: Array<[number, boolean]> = [[h, hf]];
      let gap = 0;
      while (chain.length < n) {
        const [ci, cf] = chain[chain.length - 1];
        const at = end(pieces[ci], cf);
        let next: [number, boolean] | null = null;
        let d = Infinity;
        for (let i = 0; i < n; i++) {
          if (used.has(i)) continue;
          for (const f of [false, true]) {
            const g = dist(at, start(pieces[i], f));
            if (g < d) { d = g; next = [i, f]; }
          }
        }
        used.add(next![0]);
        chain.push(next!);
        gap += d;
      }
      if (!best || gap < best.gap) best = { chain, gap };
    }
  }
  const total = pieces.reduce((s, p) => s + p.len, 0);
  if (!best || best.gap > total) return null;
  const flipped = best.chain.reduce((s, [i, f]) => s + (f ? pieces[i].len : -pieces[i].len), 0);
  const chain = flipped > 0 ? best.chain.slice().reverse() : best.chain;
  return chain.map(([i]) => pieces[i]);
}

/**
 * Which pieces belong to each of `parts` equal shares of a run, top first.
 * A piece belongs to a share that holds at least half of it, and every share
 * gets the piece that covers most of it, so no part is left off the map.
 */
export function shareOut(ordered: Piece[], parts: number): string[][] {
  const total = ordered.reduce((s, p) => s + p.len, 0);
  const share = total / parts;
  const out: string[][] = Array.from({ length: parts }, () => []);
  const most: Array<{ id: string; o: number }> = Array.from({ length: parts }, () => ({ id: '', o: -1 }));
  let at = 0;
  for (const p of ordered) {
    const a = at;
    const b = (at += p.len);
    for (let k = 0; k < parts; k++) {
      const o = Math.max(0, Math.min(b, (k + 1) * share) - Math.max(a, k * share));
      if (o >= p.len / 2 && p.len > 0) out[k].push(p.id);
      if (o > most[k].o) most[k] = { id: p.id, o };
    }
  }
  for (let k = 0; k < parts; k++) if (most[k].id && !out[k].includes(most[k].id)) out[k].push(most[k].id);
  return out;
}

/**
 * A page that lists "X - Upper" and "X - Lower" for a map run drawn as one
 * "X" names the same pieces twice. Gives each part its own share of the
 * pieces instead, top to bottom, so a closed upper part does not hide an
 * open lower one. Left as matched when the parts are not upper, middle and
 * lower (or "Upper Middle" and the like), when the top or bottom part is
 * missing, or when the pieces do not line up as one run.
 */
function splitParts(runs: Array<{ name: string; osm_ids: string[] }>, fc: GeoJSON.FeatureCollection | undefined) {
  if (!fc) return;
  const byId = new Map<string, GeoJSON.Feature>();
  for (const f of fc.features) byId.set(String(f.properties?.osm_id), f);
  const groups = new Map<string, Array<{ name: string; osm_ids: string[] }>>();
  for (const r of runs) {
    if (r.osm_ids.length < 2) continue;
    const k = r.osm_ids.slice().sort().join(' ');
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  for (const entries of groups.values()) {
    if (entries.length < 2) continue;
    const pos = entries.map((e) => position(e.name));
    if (pos.some((p) => p === undefined) || new Set(pos).size !== pos.length) continue;
    // Both ends listed ("Upper" and "Lower"), so the parts cover the whole run.
    const slots = (pos as number[]).slice().sort((a, b) => a - b);
    if (slots[0] !== 0 || slots[slots.length - 1] !== 2) continue;
    const pieces = entries[0].osm_ids.map((id) => byId.get(id)).map((f) => (f ? pieceOf(f) : null));
    if (pieces.some((p) => !p)) continue;
    const ordered = orderPieces(pieces as Piece[]);
    if (!ordered) continue;
    const shares = shareOut(ordered, slots.length);
    entries.forEach((e, i) => { e.osm_ids = shares[slots.indexOf(pos[i]!)]; });
  }
}

/** The resort a status belongs to, as the store needs it: its id and time zone. */
export interface StatusResort { id: string; timezone: string }

export class StatusStore {
  /** The stored status matched again to the map and the day's tracks as they are now, per resort. */
  private matched = new Map<string, { body: string; features: ResortFeatures; tracks: string; status: ResortStatus }>();

  constructor(private db: DB) {}

  /** What changes when the day's runs at the resort do (new, longer or reprocessed). */
  private tracksKey(resortId: string, day: string): string {
    const r = this.db.prepare(
      `SELECT COUNT(*) AS n, MAX(s."end") AS e, SUM(s.start % 1000003) AS h FROM segments s JOIN trips tr ON tr.id = s.trip_id
       WHERE tr.resort_id = ? AND s.day = ? AND s.type = 'run'`,
    ).get(resortId, day) as { n: number; e: number | null; h: number | null };
    return `${day} ${r.n} ${r.e ?? 0} ${r.h ?? 0}`;
  }

  /** Riders' runs at the resort on a day, each as its own line of [lon, lat]. */
  private tracks(resortId: string, day: string): number[][][] {
    const rows = this.db.prepare(
      `SELECT s.rider_id AS r, s.trip_id AS tr, s.start AS st, p.lon AS lon, p.lat AS lat
       FROM segments s JOIN trips tr ON tr.id = s.trip_id
       JOIN points p ON p.trip_id = s.trip_id AND p.day = s.day AND p.rider_id = s.rider_id AND p.t >= s.start AND p.t <= s."end"
       WHERE tr.resort_id = ? AND s.day = ? AND s.type = 'run' AND p.merged = 1
       ORDER BY s.rider_id, s.trip_id, s.start, p.t`,
    ).all(resortId, day) as Array<{ r: string; tr: string; st: number; lon: number; lat: number }>;
    const out: number[][][] = [];
    let at = '';
    for (const p of rows) {
      const k = `${p.r} ${p.tr} ${p.st}`;
      if (k !== at) { out.push([]); at = k; }
      out[out.length - 1].push([p.lon, p.lat]);
    }
    return out;
  }

  /**
   * The newest status. Given the resort's map, its names are matched to that
   * map again (kept until the status, the map or the day's tracks change), so
   * a new map package or a better matcher reaches a status shared before it.
   */
  get(resort: string | StatusResort, features?: ResortFeatures | null): ResortStatus | null {
    const resortId = typeof resort === 'string' ? resort : resort.id;
    const row = this.db.prepare('SELECT body FROM resort_status WHERE resort_id = ?').get(resortId) as { body: string } | undefined;
    if (!row) return null;
    if (!features) return JSON.parse(row.body) as ResortStatus;
    const stored = JSON.parse(row.body) as ResortStatus;
    const day = typeof resort === 'string' ? null : localDate(stored.source_time, resort.timezone);
    const tracksKey = day ? this.tracksKey(resortId, day) : '';
    const hit = this.matched.get(resortId);
    if (hit && hit.body === row.body && hit.features === features && hit.tracks === tracksKey) return hit.status;
    const input: ResortStatusIn = {
      source_time: stored.source_time,
      lifts: stored.lifts.map(({ osm_ids: _, ...l }) => l),
      runs: stored.runs.map(({ osm_ids: _, ...r }) => r) as ResortStatusIn['runs'], // as shared
    };
    const status: ResortStatus = { ...stored, ...matchStatus(input, features, day ? this.tracks(resortId, day) : []) };
    this.matched.set(resortId, { body: row.body, features, tracks: tracksKey, status });
    return status;
  }

  /**
   * After a rider's day at the resort is processed: whether the links of the
   * status shown now changed with the new tracks (an open map should fetch it
   * again).
   */
  linksChanged(resort: StatusResort, features: ResortFeatures | null, day: string): boolean {
    if (!features) return false;
    const before = this.matched.get(resort.id)?.status;
    const now = this.get(resort, features);
    if (!now || localDate(now.source_time, resort.timezone) !== day) return false;
    return JSON.stringify(before?.links ?? []) !== JSON.stringify(now.links ?? []);
  }

  /** Keeps the newest by source_time. Returns the status now kept and whether it changed. */
  put(resort: string | StatusResort, input: ResortStatusIn, sharedBy: string | null, features: ResortFeatures | null, now = Date.now()): { status: ResortStatus; stored: boolean } {
    const resortId = typeof resort === 'string' ? resort : resort.id;
    const current = this.get(resortId);
    if (current && current.source_time >= input.source_time) return { status: current, stored: false };
    const status: ResortStatus = { resort_id: resortId, source_time: input.source_time, received_at: now, shared_by: sharedBy, ...matchStatus(input, features) };
    this.db.prepare(
      `INSERT INTO resort_status (resort_id, source_time, received_at, body) VALUES (?, ?, ?, ?)
       ON CONFLICT(resort_id) DO UPDATE SET source_time = excluded.source_time, received_at = excluded.received_at, body = excluded.body`,
    ).run(resortId, input.source_time, now, JSON.stringify(status));
    // Answer with the day's tracks too, as a fetch would.
    return { status: (typeof resort !== 'string' && this.get(resort, features)) || status, stored: true };
  }
}
