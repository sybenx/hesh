// Map runs and lifts as flat shapes, for "how far is this run from that one"
// when matching a resort's status page to its map (status.ts).

/** Meters per degree of latitude; longitude is scaled by the resort's latitude. */
const M_PER_DEG = 111_320;

export interface Shape {
  id: string;
  /** Lines in meters (x east, y north), Polygon rings included as lines. */
  lines: Array<{ xs: number[]; ys: number[] }>;
  /** Areas (outer rings) in meters, for "inside". */
  rings: Array<{ xs: number[]; ys: number[] }>;
  box: [number, number, number, number];
}

export class Shapes {
  private k: number;
  private lat0: number;
  readonly byId = new Map<string, Shape>();

  constructor(fcs: Array<GeoJSON.FeatureCollection | undefined>) {
    let sum = 0, n = 0;
    for (const fc of fcs) for (const f of fc?.features ?? []) {
      const c = first(f.geometry);
      if (c) { sum += c[1]; n++; }
    }
    this.lat0 = n ? sum / n : 0;
    this.k = Math.cos((this.lat0 * Math.PI) / 180);
    for (const fc of fcs) for (const f of fc?.features ?? []) {
      const id = f.properties?.osm_id;
      if (typeof id !== 'string' || !f.geometry) continue;
      const s = this.shape(id, f.geometry);
      if (s) this.byId.set(id, s);
    }
  }

  private shape(id: string, g: GeoJSON.Geometry): Shape | null {
    const lines: Shape['lines'] = [];
    const rings: Shape['rings'] = [];
    const line = (cs: GeoJSON.Position[]) => ({ xs: cs.map((c) => c[0] * this.k * M_PER_DEG), ys: cs.map((c) => (c[1] - this.lat0) * M_PER_DEG) });
    if (g.type === 'LineString') lines.push(line(g.coordinates));
    else if (g.type === 'MultiLineString') for (const l of g.coordinates) lines.push(line(l));
    else if (g.type === 'Polygon' || g.type === 'MultiPolygon') {
      for (const poly of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) {
        poly.forEach((r, i) => { lines.push(line(r)); if (i === 0) rings.push(line(r)); });
      }
    }
    const good = lines.filter((l) => l.xs.length > 0);
    if (!good.length) return null;
    const box: Shape['box'] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const l of good) for (let i = 0; i < l.xs.length; i++) {
      box[0] = Math.min(box[0], l.xs[i]); box[1] = Math.min(box[1], l.ys[i]);
      box[2] = Math.max(box[2], l.xs[i]); box[3] = Math.max(box[3], l.ys[i]);
    }
    return { id, lines: good, rings, box };
  }

  /** Meters between two features (0 when they touch or one is inside the other's area); Infinity when either is unknown or they are farther apart than `within`. */
  distance(a: string, b: string, within = Infinity): number {
    const A = this.byId.get(a), B = this.byId.get(b);
    if (!A || !B) return Infinity;
    const gapX = Math.max(0, A.box[0] - B.box[2], B.box[0] - A.box[2]);
    const gapY = Math.max(0, A.box[1] - B.box[3], B.box[1] - A.box[3]);
    if (Math.hypot(gapX, gapY) > within) return Infinity;
    return Math.min(oneWay(A, B), oneWay(B, A));
  }
}

/** The nearest any point of A comes to B's lines, or 0 when a point of A is inside B's area. */
function oneWay(A: Shape, B: Shape): number {
  let best = Infinity;
  for (const l of A.lines) {
    for (let i = 0; i < l.xs.length; i++) {
      const x = l.xs[i], y = l.ys[i];
      for (const r of B.rings) if (inRing(x, y, r)) return 0;
      for (const m of B.lines) {
        if (m.xs.length === 1) { best = Math.min(best, Math.hypot(x - m.xs[0], y - m.ys[0])); continue; }
        for (let j = 1; j < m.xs.length; j++) best = Math.min(best, segDist(x, y, m.xs[j - 1], m.ys[j - 1], m.xs[j], m.ys[j]));
      }
    }
  }
  return best;
}

function segDist(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

function inRing(x: number, y: number, r: { xs: number[]; ys: number[] }): boolean {
  let inside = false;
  for (let i = 0, j = r.xs.length - 1; i < r.xs.length; j = i++) {
    if (r.ys[i] > y !== r.ys[j] > y && x < ((r.xs[j] - r.xs[i]) * (y - r.ys[i])) / (r.ys[j] - r.ys[i]) + r.xs[i]) inside = !inside;
  }
  return inside;
}

function first(g: GeoJSON.Geometry | null | undefined): number[] | null {
  let v: unknown = g && 'coordinates' in g ? g.coordinates : null;
  while (Array.isArray(v) && Array.isArray(v[0])) v = v[0];
  return Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'number' ? (v as number[]) : null;
}
