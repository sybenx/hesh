// Links (contract 0.9.21): the short stretch of a closed run that joins the
// bottom of one open run to another open run or an open lift. A status page
// closes a run as a whole, but the bit of it between two open runs is often
// skied (Coyote Crossing into Ski School Ledges at Vail, over the end of
// Practice Parkway), and without it the map shows an open run that stops
// dead in closed terrain.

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

export interface Link { osm_id: string; coordinates: number[][] }

interface Line { id: string; coords: number[][]; xs: number[]; ys: number[]; box: [number, number, number, number] }

/**
 * `open` and `closed` are run osm_ids as every client reads the status
 * (open if any entry naming it is open; area_closed ones are closed); runs
 * in neither have no status and are left alone. `liftBottoms` are the first
 * points of the lifts that run ([lon, lat]).
 */
export function findLinks(runs: GeoJSON.FeatureCollection, open: Set<string>, closed: Set<string>, liftBottoms: number[][]): Link[] {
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

  const found = new Map<string, Link>();
  for (const run of openLines) {
    const last = run.xs.length - 1;
    const ex = run.xs[last], ey = run.ys[last];
    if (arrives(ex, ey, run.id)) continue; // its bottom already meets something open
    // Shortest way down the closed runs (the way they are drawn) until
    // something open is reached. Riders stay on the run they are on rather
    // than cut across onto another one, so changing runs counts extra.
    const key = (li: number, pi: number) => li * 100_000 + pi;
    const cost = new Map<number, number>();
    const prev = new Map<number, number>();
    const queue: Array<[number, number, number, number]> = []; // [cost, meters, line, point]
    for (const [li, pi] of pointsNear(ex, ey)) { cost.set(key(li, pi), 0); queue.push([0, 0, li, pi]); }
    let goal: number | null = null;
    while (queue.length) {
      queue.sort((a, b) => a[0] - b[0]);
      const [c, d, li, pi] = queue.shift()!;
      const here = key(li, pi);
      if (c > (cost.get(here) ?? Infinity)) continue;
      const l = closedLines[li];
      if (d > 0 && arrives(l.xs[pi], l.ys[pi], run.id)) { goal = here; break; }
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
    if (goal === null) continue;
    // Go on to the point closest to what it reached, so the link meets it.
    for (let li = Math.floor(goal / 100_000), pi = goal % 100_000, l = closedLines[li]; pi + 1 < l.xs.length;) {
      if (arrival(l.xs[pi + 1], l.ys[pi + 1], run.id) >= arrival(l.xs[pi], l.ys[pi], run.id)) break;
      prev.set(key(li, pi + 1), key(li, pi));
      goal = key(li, ++pi);
    }
    // The path back to the start, as stretches of each closed run it used.
    const steps: Array<[number, number]> = [];
    for (let at: number | undefined = goal; at !== undefined; at = prev.get(at)) steps.unshift([Math.floor(at / 100_000), at % 100_000]);
    let i = 0;
    while (i < steps.length) {
      let j = i;
      while (j + 1 < steps.length && steps[j + 1][0] === steps[i][0]) j++;
      const l = closedLines[steps[i][0]];
      const from = steps[i][1], to = steps[j][1];
      // One closed run can hold more than one link; the same stretch is kept once.
      if (to > from) found.set(`${l.id} ${from} ${to}`, { osm_id: l.id, coordinates: l.coords.slice(from, to + 1) });
      i = j + 1;
    }
  }
  return [...found.values()];
}
