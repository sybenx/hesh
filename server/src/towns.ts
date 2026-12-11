// Which town a position is in, anywhere we have a map of (contract 0.9.25):
// "In Frisco" on the drive home. The list is made by pipeline/towns.py.
import data from './generated/towns.json' with { type: 'json' };
import { haversine } from './geo.js';

type Ring = Array<[number, number]>;
interface Limit { name: string; rings: Ring[]; box: [number, number, number, number] }
export interface TownAt { name: string; m: number; inside?: boolean }

const raw = data as unknown as { limits: Array<[string, Ring[]]>; places: Array<[string, number, number]> };

const limits: Limit[] = raw.limits.map(([name, rings]) => {
  const box: Limit['box'] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of rings) for (const [x, y] of r) {
    if (x < box[0]) box[0] = x;
    if (y < box[1]) box[1] = y;
    if (x > box[2]) box[2] = x;
    if (y > box[3]) box[3] = y;
  }
  return { name, rings, box };
});

function contains(l: Limit, lon: number, lat: number): boolean {
  let c = false;
  for (const r of l.rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) c = !c;
    }
  }
  return c;
}

/** Meters to the nearest point of the town's limits. */
function toEdge(l: Limit, lon: number, lat: number): number {
  const kx = 111_320 * Math.cos((lat * Math.PI) / 180), ky = 110_574;
  let best = Infinity;
  for (const r of l.rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const ax = (r[j][0] - lon) * kx, ay = (r[j][1] - lat) * ky;
      const dx = (r[i][0] - lon) * kx - ax, dy = (r[i][1] - lat) * ky - ay;
      const n = dx * dx + dy * dy;
      const t = n ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / n)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}

/** The town a position is inside, else the nearest one within [reachM]. Null when there is none. */
export function townAt(lon: number, lat: number, reachM: number): TownAt | null {
  const dy = reachM / 110_574, dx = reachM / (111_320 * Math.cos((lat * Math.PI) / 180));
  let near: TownAt | null = null;
  for (const l of limits) {
    if (lon < l.box[0] - dx || lon > l.box[2] + dx || lat < l.box[1] - dy || lat > l.box[3] + dy) continue;
    if (contains(l, lon, lat)) return { name: l.name, m: 0, inside: true };
    const m = toEdge(l, lon, lat);
    if (m <= reachM && (!near || m < near.m)) near = { name: l.name, m, inside: false };
  }
  for (const [name, x, y] of raw.places) {
    if (Math.abs(x - lon) > dx || Math.abs(y - lat) > dy) continue;
    const m = haversine(lat, lon, y, x);
    if (m <= reachM && (!near || m < near.m)) near = { name, m };
  }
  return near;
}
