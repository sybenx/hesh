// Boundary checks: point in polygon, plus a buffer distance past the edge.
import type { GeoJsonPolygon } from './contract.js';

type Ring = number[][];
type Poly = Ring[];

const R = 6371008.8;

export function polygonsOf(g: GeoJsonPolygon): Poly[] {
  if (g.type === 'Polygon') return [g.coordinates as Poly];
  return g.coordinates as Poly[];
}

function inRing(lon: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function inside(lon: number, lat: number, g: GeoJsonPolygon): boolean {
  for (const poly of polygonsOf(g)) {
    if (!poly.length || !inRing(lon, lat, poly[0])) continue;
    let inHole = false;
    for (let h = 1; h < poly.length; h++) if (inRing(lon, lat, poly[h])) inHole = true;
    if (!inHole) return true;
  }
  return false;
}

/** Distance in meters from a point to a segment, on a local flat projection. */
function segDist(lon: number, lat: number, a: number[], b: number[]): number {
  const k = Math.cos((lat * Math.PI) / 180);
  const ax = (a[0] - lon) * k, ay = a[1] - lat;
  const bx = (b[0] - lon) * k, by = b[1] - lat;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let u = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
  u = Math.max(0, Math.min(1, u));
  const x = ax + u * dx, y = ay + u * dy;
  return Math.sqrt(x * x + y * y) * (Math.PI / 180) * R;
}

export function distanceToEdge(lon: number, lat: number, g: GeoJsonPolygon): number {
  let best = Infinity;
  for (const poly of polygonsOf(g)) {
    for (const ring of poly) {
      for (let i = 1; i < ring.length; i++) best = Math.min(best, segDist(lon, lat, ring[i - 1], ring[i]));
    }
  }
  return best;
}

/** Inside the boundary, or within `bufferM` of its edge. */
export function insideWithBuffer(lon: number, lat: number, g: GeoJsonPolygon, bufferM: number): boolean {
  if (inside(lon, lat, g)) return true;
  return bufferM > 0 && distanceToEdge(lon, lat, g) <= bufferM;
}

/**
 * About how much of [a]'s area lies inside [b], from 0 to 1: the share of a
 * grid of points over [a] that fall inside both. Good enough to tell "the
 * same place drawn twice" (near 1) from neighbors that only touch (near 0).
 */
export function areaShare(a: GeoJsonPolygon, b: GeoJsonPolygon, steps = 24): number {
  const [w, s, e, n] = bbox(a);
  const [bw, bs, be, bn] = bbox(b);
  if (bw > e || be < w || bs > n || bn < s) return 0;
  let inA = 0, inBoth = 0;
  for (let i = 0; i < steps; i++) {
    const lon = w + ((e - w) * (i + 0.5)) / steps;
    for (let j = 0; j < steps; j++) {
      const lat = s + ((n - s) * (j + 0.5)) / steps;
      if (!inside(lon, lat, a)) continue;
      inA++;
      if (inside(lon, lat, b)) inBoth++;
    }
  }
  return inA ? inBoth / inA : 0;
}

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bbox(g: GeoJsonPolygon): [number, number, number, number] {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const poly of polygonsOf(g)) {
    for (const [x, y] of poly[0] ?? []) {
      w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y);
    }
  }
  return [w, s, e, n];
}

/**
 * Pulls a Polygon or MultiPolygon geometry out of any GeoJSON object: a bare
 * geometry, a Feature, or a FeatureCollection (all polygons merged).
 */
export function extractBoundary(input: unknown): GeoJsonPolygon {
  const polys: Poly[] = [];
  const visit = (o: unknown): void => {
    if (!o || typeof o !== 'object') return;
    const obj = o as { type?: string; coordinates?: unknown; geometry?: unknown; features?: unknown[]; geometries?: unknown[] };
    switch (obj.type) {
      case 'Polygon': polys.push(obj.coordinates as Poly); break;
      case 'MultiPolygon': polys.push(...(obj.coordinates as Poly[])); break;
      case 'Feature': visit(obj.geometry); break;
      case 'FeatureCollection': for (const f of obj.features ?? []) visit(f); break;
      case 'GeometryCollection': for (const f of obj.geometries ?? []) visit(f); break;
    }
  };
  visit(input);
  if (!polys.length) throw new Error('no Polygon or MultiPolygon in the boundary file');
  for (const poly of polys) {
    for (const ring of poly) {
      if (!Array.isArray(ring) || ring.length < 4) throw new Error('boundary ring needs at least 4 positions');
      for (const pos of ring) {
        const [x, y] = pos;
        if (typeof x !== 'number' || typeof y !== 'number' || Math.abs(x) > 180 || Math.abs(y) > 90) {
          throw new Error('boundary positions must be [lon, lat] in degrees');
        }
      }
    }
  }
  return polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys };
}
