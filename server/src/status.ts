// Run and lift status shared by riders (contract 0.7.0): names from the
// resort's own status page are matched to the map's runs and lifts.
import type { DB } from './db.js';
import { haversine } from './geo.js';
import type { S } from './contract.js';
import type { ResortFeatures } from './processing/index.js';

export type ResortStatusIn = S['ResortStatusIn'];
export type ResortStatus = S['ResortStatus'];

/**
 * Words that only say what kind of lift or run it is ("Express", "Platter",
 * "Bowl", "Run"). Dropped only in the last, loosest pass.
 */
const KIND_WORDS = new Set(['express', 'lift', 'chair', 'chairlift', 'quad', 'six', 'platter', 'tbar', 't', 'bar', 'carpet', 'surface', 'the', 'run', 'bowl']);
/** Segment words some maps put in front ("Lower Lion's Way") and status pages after ("Lionsway - Lower"). */
const SEGMENT_PREFIX = /^(upper|lower|middle|east|west|north|south)\s+/i;

function words(name: string): string[] {
  return name
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // accents: "Cafe" = "Caf\u00e9"
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/#\s*\d+\b/g, ' ') // "#38"
    .replace(/\bno\.?\s*\d+\b/g, ' ') // "No. 4"
    .replace(/['\u2019`]/g, '') // apostrophes join: "Earl's" = "Earls"
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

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

/** Matches status names to map features, from the strictest rule to the loosest. */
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

  match(name: string): string[] {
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

/** Status entries with the map features they name. */
export function matchStatus(input: ResortStatusIn, features: ResortFeatures | null): Pick<ResortStatus, 'lifts' | 'runs'> {
  const lifts = new NameMatcher(named(features?.lifts));
  const runs = new NameMatcher(named(features?.runs));
  const out = {
    lifts: input.lifts.map((l) => ({ ...l, osm_ids: lifts.match(l.name) })),
    runs: input.runs.map((r) => ({ ...r, osm_ids: runs.match(r.name) })),
  };
  splitParts(out.runs, features?.runs);
  return out;
}

// ------------------------------------------------------------ parts of one run

/** Where a part sits on its run, top to bottom. */
const POSITION: Record<string, number> = { upper: 0, top: 0, middle: 1, mid: 1, lower: 2, bottom: 2 };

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
 * open lower one. Left as matched when the parts are not plain upper,
 * middle and lower, or the pieces do not line up as one run.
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
    const pos = entries.map((e) => POSITION[segment(e.name)]);
    if (pos.some((p) => p === undefined) || new Set(pos).size !== pos.length) continue;
    const shape = [...pos].sort().join('');
    const slots = shape === '02' ? [0, 2] : shape === '012' ? [0, 1, 2] : null;
    if (!slots) continue;
    const pieces = entries[0].osm_ids.map((id) => byId.get(id)).map((f) => (f ? pieceOf(f) : null));
    if (pieces.some((p) => !p)) continue;
    const ordered = orderPieces(pieces as Piece[]);
    if (!ordered) continue;
    const shares = shareOut(ordered, slots.length);
    entries.forEach((e, i) => { e.osm_ids = shares[slots.indexOf(pos[i])]; });
  }
}

export class StatusStore {
  /** The stored status matched again to the map as it is now, per resort. */
  private matched = new Map<string, { body: string; features: ResortFeatures; status: ResortStatus }>();

  constructor(private db: DB) {}

  /**
   * The newest status. Given the resort's map, its names are matched to that
   * map again (kept until the status or the map changes), so a new map
   * package or a better matcher reaches a status shared before it.
   */
  get(resortId: string, features?: ResortFeatures | null): ResortStatus | null {
    const row = this.db.prepare('SELECT body FROM resort_status WHERE resort_id = ?').get(resortId) as { body: string } | undefined;
    if (!row) return null;
    if (!features) return JSON.parse(row.body) as ResortStatus;
    const hit = this.matched.get(resortId);
    if (hit && hit.body === row.body && hit.features === features) return hit.status;
    const stored = JSON.parse(row.body) as ResortStatus;
    const input: ResortStatusIn = {
      source_time: stored.source_time,
      lifts: stored.lifts.map(({ osm_ids: _, ...l }) => l),
      runs: stored.runs.map(({ osm_ids: _, ...r }) => r) as ResortStatusIn['runs'], // as shared
    };
    const status: ResortStatus = { ...stored, ...matchStatus(input, features) };
    this.matched.set(resortId, { body: row.body, features, status });
    return status;
  }

  /** Keeps the newest by source_time. Returns the status now kept and whether it changed. */
  put(resortId: string, input: ResortStatusIn, sharedBy: string | null, features: ResortFeatures | null, now = Date.now()): { status: ResortStatus; stored: boolean } {
    const current = this.get(resortId);
    if (current && current.source_time >= input.source_time) return { status: current, stored: false };
    const status: ResortStatus = { resort_id: resortId, source_time: input.source_time, received_at: now, shared_by: sharedBy, ...matchStatus(input, features) };
    this.db.prepare(
      `INSERT INTO resort_status (resort_id, source_time, received_at, body) VALUES (?, ?, ?, ?)
       ON CONFLICT(resort_id) DO UPDATE SET source_time = excluded.source_time, received_at = excluded.received_at, body = excluded.body`,
    ).run(resortId, input.source_time, now, JSON.stringify(status));
    return { status, stored: true };
  }
}
