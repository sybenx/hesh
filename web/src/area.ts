// The shown resort's boundary, for telling riders on the ski area from
// riders who have left it (walking in town, driving home). Same test the
// phones use to slow their GPS: past the edge by more than the fix's
// accuracy, and at least 25 m.

type Ring = [number, number][];

let polys: Ring[][] = [];
let resortId: string | null = null;
const cache = new Map<string, boolean>();

const MIN_M = 25;
const M_PER_DEG = 111_320;

export function setArea(id: string, fc: GeoJSON.FeatureCollection) {
  resortId = id;
  polys = [];
  cache.clear();
  for (const f of fc.features) {
    const g = f.geometry;
    if (g?.type === 'Polygon') polys.push(g.coordinates as Ring[]);
    else if (g?.type === 'MultiPolygon') for (const p of g.coordinates) polys.push(p as Ring[]);
  }
}

export function clearArea() {
  resortId = null;
  polys = [];
  cache.clear();
}

/** The resort whose boundary is loaded, if any. */
export function areaResort(): string | null {
  return resortId;
}

function inRing(lon: number, lat: number, ring: Ring): boolean {
  let yes = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) yes = !yes;
  }
  return yes;
}

/** Meters from the point to the nearest boundary edge. */
function edgeM(lon: number, lat: number): number {
  const kx = M_PER_DEG * Math.cos((lat * Math.PI) / 180), ky = M_PER_DEG;
  let best = Infinity;
  for (const p of polys) for (const ring of p) {
    for (let i = 1; i < ring.length; i++) {
      const ax = (ring[i - 1][0] - lon) * kx, ay = (ring[i - 1][1] - lat) * ky;
      const bx = (ring[i][0] - lon) * kx, by = (ring[i][1] - lat) * ky;
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}

/** True when the point is clearly outside the ski area. False when no
 *  boundary is loaded (nothing to judge by). */
export function offArea(lon: number, lat: number, accM?: number | null): boolean {
  if (!polys.length) return false;
  const margin = Math.max(accM ?? 0, MIN_M);
  const key = `${lon.toFixed(5)},${lat.toFixed(5)},${Math.round(margin)}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const inside = polys.some((p) => inRing(lon, lat, p[0]) && !p.slice(1).some((h) => inRing(lon, lat, h)));
  const off = !inside && edgeM(lon, lat) > margin;
  if (cache.size > 500) cache.clear();
  cache.set(key, off);
  return off;
}
