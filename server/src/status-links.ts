// Links (contract 0.9.21): the short stretch of a closed run that joins the
// bottom of one open run to another open run or an open lift. A status page
// closes a run as a whole, but the bit of it between two open runs is often
// skied (Coyote Crossing into Ski School Ledges at Vail, over the end of
// Practice Parkway), and without it the map shows an open run that stops
// dead in closed terrain. Where riders have skied across the gap that day,
// the link is the way they went; until then it is the likeliest way.

/** Meters per degree of latitude. */
const M_PER_DEG = 111_320;
/** How close two lines must come to count as joined. */
const JOIN_M = 25;
/** How close a run must end to a lift's bottom to count as reaching it. */
const LIFT_M = 60;
/** The longest stretch of closed run that still counts as a link. */
export const LINK_MAX_M = 300;
/** What changing from one closed run to another counts as, in metres of the run you are on. */
const SWITCH_M = 150;
/** How close a rider's track must pass to a closed run to count as on it. */
const TRACK_M = 20;
/** How much of a piece of closed run a track must follow (or this many metres) to count as skied. */
const TRACK_SHARE = 0.5;
const TRACK_SPAN_M = 25;

export interface Link { osm_id: string; coordinates: number[][] }

interface Line { id: string; coords: number[][]; xs: number[]; ys: number[]; box: [number, number, number, number] }

/**
 * `open` and `closed` are run osm_ids as every client reads the status
 * (open if any entry naming it is open; area_closed ones are closed); runs
 * in neither have no status and are left alone. `liftBottoms` are the first
 * points of the lifts that run ([lon, lat]). `tracks` are riders' runs
 * that day ([lon, lat] points in time order), each run on its own.
 */
export function findLinks(runs: GeoJSON.FeatureCollection, open: Set<string>, closed: Set<string>, liftBottoms: number[][], tracks: number[][][] = []): Link[] {
  let lat0 = 0, n = 0;
  for (const f of runs.features) if (f.geometry?.type === 'LineString' && f.geometry.coordinates.length) { lat0 += f.geometry.coordinates[0][1]; n++; }
  if (!n) return [];
  lat0 /= n;
  const k = Math.cos((lat0 * Math.PI) / 180) * M_PER_DEG;
  const X = (c: number[]) => c[0] * k;
  const Y = (c: number[]) => (c[1] - lat0) * M_PER_DEG;
  const line = (id: string, coords: number[][]): Line => {
    const xs = coords.map(X), ys = coords.map(Y);
    return { id, coords, xs, ys, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
  };
  const openLines: Line[] = [];
  const closedLines: Line[] = [];
  for (const f of runs.features) {
    const id = f.properties?.osm_id;
    if (typeof id !== 'string' || f.geometry?.type !== 'LineString' || f.geometry.coordinates.length < 2) continue;
    if (open.has(id)) openLines.push(line(id, f.geometry.coordinates));
    else if (closed.has(id)) closedLines.push(line(id, f.geometry.coordinates));
  }
  if (!openLines.length || !closedLines.length) return [];
  const lifts = liftBottoms.map((c) => [X(c), Y(c)]);

  /** Meters from a point to a line, or Infinity when farther than `r`. */
  const toLine = (x: number, y: number, l: Line, r: number): number => {
    if (x < l.box[0] - r || x > l.box[2] + r || y < l.box[1] - r || y > l.box[3] + r) return Infinity;
    let best = Infinity;
    for (let i = 1; i < l.xs.length; i++) {
      const ax = l.xs[i - 1] - x, ay = l.ys[i - 1] - y, dx = l.xs[i] - l.xs[i - 1], dy = l.ys[i] - l.ys[i - 1];
      const len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
    return best <= r ? best : Infinity;
  };
  /** How far a point is from an open run (other than `except`) or an open lift's bottom; Infinity when it has not arrived. */
  const arrival = (x: number, y: number, except: string): number => {
    let best = Infinity;
    for (const [lx, ly] of lifts) { const d = Math.hypot(lx - x, ly - y); if (d <= LIFT_M) best = Math.min(best, d); }
    for (const l of openLines) if (l.id !== except) best = Math.min(best, toLine(x, y, l, JOIN_M));
    return best;
  };
  const arrives = (x: number, y: number, except: string) => arrival(x, y, except) < Infinity;

  // Closed-run points on a coarse grid, for "which closed runs meet here".
  const CELL = 50;
  const grid = new Map<string, Array<[number, number]>>(); // cell -> [line index, point index]
  closedLines.forEach((l, li) => l.xs.forEach((x, pi) => {
    const key = `${Math.floor(x / CELL)},${Math.floor(l.ys[pi] / CELL)}`;
    (grid.get(key) ?? grid.set(key, []).get(key)!).push([li, pi]);
  }));
  const pointsNear = (x: number, y: number): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      for (const [li, pi] of grid.get(`${cx + i},${cy + j}`) ?? []) {
        if (Math.hypot(closedLines[li].xs[pi] - x, closedLines[li].ys[pi] - y) <= JOIN_M) out.push([li, pi]);
      }
    }
    return out;
  };

  const skied = skiedPieces(closedLines, tracks, X, Y);
  const key = (li: number, pi: number) => li * 100_000 + pi;
  const line_ = (at: number) => Math.floor(at / 100_000);
  const point = (at: number) => at % 100_000;
  const found = new Map<string, Link>();
  /** Keep the pieces of closed run (line, point to point + 1) as stretches. */
  const keep = (pieces: Array<[number, number]>) => {
    const byLine = new Map<number, number[]>();
    for (const [li, pi] of pieces) (byLine.get(li) ?? byLine.set(li, []).get(li)!).push(pi);
    for (const [li, pis] of byLine) {
      const l = closedLines[li];
      const sorted = [...new Set(pis)].sort((a, b) => a - b);
      let from = sorted[0];
      for (let i = 0; i < sorted.length; i++) {
        if (i + 1 < sorted.length && sorted[i + 1] === sorted[i] + 1) continue;
        const to = sorted[i] + 1;
        // One closed run can hold more than one link; the same stretch is kept once.
        found.set(`${l.id} ${from} ${to}`, { osm_id: l.id, coordinates: l.coords.slice(from, to + 1) });
        if (i + 1 < sorted.length) from = sorted[i + 1];
      }
    }
  };

  for (const run of openLines) {
    const last = run.xs.length - 1;
    const ex = run.xs[last], ey = run.ys[last];
    if (arrives(ex, ey, run.id)) continue; // its bottom already meets something open
    const starts = pointsNear(ex, ey);
    const onTracks = skied.size ? viaTracks(run.id, starts) : null;
    if (onTracks) keep(onTracks);
    else { const guess = likeliest(run.id, starts); if (guess) keep(guess); }
  }
  return [...found.values()];

  /**
   * Every piece of closed run that riders skied on some way from this open
   * run's bottom to something open, or null when nobody went across.
   */
  function viaTracks(runId: string, starts: Array<[number, number]>): Array<[number, number]> | null {
    const dist = new Map<number, number>();
    const into = new Map<number, number[]>(); // node -> the nodes it was reached from
    const queue: Array<[number, number]> = [];
    for (const [li, pi] of starts) { dist.set(key(li, pi), 0); queue.push([0, key(li, pi)]); }
    const arrived: number[] = [];
    while (queue.length) {
      queue.sort((a, b) => a[0] - b[0]);
      const [d, at] = queue.shift()!;
      if (d > (dist.get(at) ?? Infinity)) continue;
      const li = line_(at), pi = point(at), l = closedLines[li];
      if (d > 0 && arrives(l.xs[pi], l.ys[pi], runId)) { arrived.push(at); continue; }
      const next: Array<[number, number]> = [];
      if (pi + 1 < l.xs.length && skied.has(key(li, pi))) next.push([d + Math.hypot(l.xs[pi + 1] - l.xs[pi], l.ys[pi + 1] - l.ys[pi]), key(li, pi + 1)]);
      for (const [lj, pj] of pointsNear(l.xs[pi], l.ys[pi])) if (lj !== li) next.push([d, key(lj, pj)]);
      for (const [nd, to] of next) {
        if (nd > LINK_MAX_M) continue;
        (into.get(to) ?? into.set(to, []).get(to)!).push(at);
        if (nd < (dist.get(to) ?? Infinity)) { dist.set(to, nd); queue.push([nd, to]); }
      }
    }
    if (!arrived.length) return null;
    // Back from where they arrived: the pieces on some way there.
    const pieces: Array<[number, number]> = [];
    const seen = new Set<number>(arrived);
    const stack = [...arrived];
    while (stack.length) {
      const at = stack.pop()!;
      for (const from of into.get(at) ?? []) {
        if (line_(from) === line_(at) && point(at) === point(from) + 1) pieces.push([line_(from), point(from)]);
        if (!seen.has(from)) { seen.add(from); stack.push(from); }
      }
    }
    return pieces.length ? pieces : null;
  }

  /**
   * Nobody has gone across yet: the shortest way down the closed runs (the
   * way they are drawn) until something open is reached. Riders stay on the
   * run they are on rather than cut across onto another one, so changing
   * runs counts extra.
   */
  function likeliest(runId: string, starts: Array<[number, number]>): Array<[number, number]> | null {
    const cost = new Map<number, number>();
    const prev = new Map<number, number>();
    const queue: Array<[number, number, number, number]> = []; // [cost, meters, line, point]
    for (const [li, pi] of starts) { cost.set(key(li, pi), 0); queue.push([0, 0, li, pi]); }
    let goal: number | null = null;
    while (queue.length) {
      queue.sort((a, b) => a[0] - b[0]);
      const [c, d, li, pi] = queue.shift()!;
      const here = key(li, pi);
      if (c > (cost.get(here) ?? Infinity)) continue;
      const l = closedLines[li];
      if (d > 0 && arrives(l.xs[pi], l.ys[pi], runId)) { goal = here; break; }
      const next: Array<[number, number, number, number]> = [];
      if (pi + 1 < l.xs.length) {
        const step = Math.hypot(l.xs[pi + 1] - l.xs[pi], l.ys[pi + 1] - l.ys[pi]);
        next.push([c + step, d + step, li, pi + 1]);
      }
      for (const [lj, pj] of pointsNear(l.xs[pi], l.ys[pi])) if (lj !== li) next.push([c + SWITCH_M, d, lj, pj]);
      for (const [nc, nd, lj, pj] of next) {
        if (nd > LINK_MAX_M) continue;
        const k2 = key(lj, pj);
        if (nc < (cost.get(k2) ?? Infinity)) { cost.set(k2, nc); prev.set(k2, here); queue.push([nc, nd, lj, pj]); }
      }
    }
    if (goal === null) return null;
    // Go on to the point closest to what it reached, so the link meets it.
    for (let li = line_(goal), pi = point(goal), l = closedLines[li]; pi + 1 < l.xs.length;) {
      if (arrival(l.xs[pi + 1], l.ys[pi + 1], runId) >= arrival(l.xs[pi], l.ys[pi], runId)) break;
      prev.set(key(li, pi + 1), key(li, pi));
      goal = key(li, ++pi);
    }
    const pieces: Array<[number, number]> = [];
    for (let at = goal, from = prev.get(at); from !== undefined; at = from, from = prev.get(at)) {
      if (line_(from) === line_(at) && point(at) === point(from) + 1) pieces.push([line_(from), point(from)]);
    }
    return pieces.length ? pieces : null;
  }
}

/**
 * The pieces of closed run (key line * 100000 + point, for the piece from
 * that point to the next) that some rider's track followed: it passed within
 * TRACK_M and covered at least half of the piece (or TRACK_SPAN_M of it), so
 * crossing a run on the way past does not count.
 */
export function skiedPieces(lines: Line[], tracks: number[][][], X: (c: number[]) => number, Y: (c: number[]) => number): Set<number> {
  const out = new Set<number>();
  if (!tracks.length) return out;
  const CELL = 100;
  const grid = new Map<string, Array<[number, number]>>();
  lines.forEach((l, li) => {
    for (let pi = 0; pi + 1 < l.xs.length; pi++) {
      const x0 = Math.floor((Math.min(l.xs[pi], l.xs[pi + 1]) - TRACK_M) / CELL), x1 = Math.floor((Math.max(l.xs[pi], l.xs[pi + 1]) + TRACK_M) / CELL);
      const y0 = Math.floor((Math.min(l.ys[pi], l.ys[pi + 1]) - TRACK_M) / CELL), y1 = Math.floor((Math.max(l.ys[pi], l.ys[pi + 1]) + TRACK_M) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const k = `${cx},${cy}`;
        (grid.get(k) ?? grid.set(k, []).get(k)!).push([li, pi]);
      }
    }
  });
  for (const track of tracks) {
    // Per piece: the stretch of it (0..1 along it) this track ran beside.
    const span = new Map<number, [number, number]>();
    for (const c of track) {
      const x = X(c), y = Y(c);
      for (const [li, pi] of grid.get(`${Math.floor(x / CELL)},${Math.floor(y / CELL)}`) ?? []) {
        const l = lines[li];
        const ax = l.xs[pi], ay = l.ys[pi], dx = l.xs[pi + 1] - ax, dy = l.ys[pi + 1] - ay;
        const len2 = dx * dx + dy * dy;
        if (!len2) continue;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
        if (Math.hypot(ax + t * dx - x, ay + t * dy - y) > TRACK_M) continue;
        const k = li * 100_000 + pi;
        const s = span.get(k);
        if (s) { s[0] = Math.min(s[0], t); s[1] = Math.max(s[1], t); } else span.set(k, [t, t]);
      }
    }
    for (const [k, [a, b]] of span) {
      const l = lines[Math.floor(k / 100_000)], pi = k % 100_000;
      const len = Math.hypot(l.xs[pi + 1] - l.xs[pi], l.ys[pi + 1] - l.ys[pi]);
      if ((b - a) * len >= Math.min(TRACK_SPAN_M, len * TRACK_SHARE)) out.add(k);
    }
  }
  return out;
}
