// The ski area index (contract 0.9.0): every downhill ski area in the world,
// from OpenSkiMap's bulk download (built from OpenStreetMap), so "Skiing
// here?" can name the mountain a phone is on and make a resort from it. No
// live map API: one file, fetched now and then, cut down to what lookups need.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { GeoJsonPolygon } from './contract.js';
import { bbox, distanceToEdge, haversine, inside } from './geo.js';

export const DEFAULT_SKI_AREAS_URL = 'https://tiles.openskimap.org/geojson/ski_areas.geojson';
/** A resort made from a ski area known only by a point gets a circle this wide (its boundary for lookups too). */
export const NEAR_M = 1500;
const REFRESH_MS = 7 * 24 * 3600_000;

export interface SkiAreaEntry {
  id: string;
  name: string;
  /** Polygon or MultiPolygon, or null for a point-only area. */
  geometry: GeoJsonPolygon | null;
  /** [lon, lat]: the point for a point-only area, else the middle of its bbox. */
  center: [number, number];
  bbox: [number, number, number, number];
}

interface Raw { type?: string; features?: { properties?: Record<string, unknown>; geometry?: { type?: string; coordinates?: unknown } | null }[] }

/** The downhill ski areas with a name in an OpenSkiMap ski_areas GeoJSON, cut down. */
export function compact(raw: Raw): SkiAreaEntry[] {
  const out: SkiAreaEntry[] = [];
  for (const f of raw.features ?? []) {
    const p = f.properties ?? {};
    const id = typeof p.id === 'string' ? p.id : typeof p.id === 'number' ? String(p.id) : null;
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    const acts = Array.isArray(p.activities) ? p.activities : null;
    if (!id || !name || (acts && !acts.includes('downhill'))) continue;
    if (p.status === 'abandoned' || p.status === 'disused') continue;
    const g = f.geometry;
    if (!g) continue;
    if (g.type === 'Point' && Array.isArray(g.coordinates)) {
      const [lon, lat] = g.coordinates as number[];
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const d = NEAR_M / 111_000;
      const k = d / Math.max(0.1, Math.cos((lat * Math.PI) / 180));
      out.push({ id, name, geometry: null, center: [lon, lat], bbox: [lon - k, lat - d, lon + k, lat + d] });
    } else if ((g.type === 'Polygon' || g.type === 'MultiPolygon') && Array.isArray(g.coordinates)) {
      const geometry = { type: g.type, coordinates: g.coordinates } as GeoJsonPolygon;
      let b: [number, number, number, number];
      try { b = bbox(geometry); } catch { continue; }
      out.push({ id, name, geometry, center: [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], bbox: b });
    }
  }
  return out;
}

/** A circle of [radiusM] around a point, as a Polygon (for a point-only ski area). */
export function circle(lon: number, lat: number, radiusM: number, steps = 48): GeoJsonPolygon {
  const ring: number[][] = [];
  const dLat = radiusM / 111_000;
  const dLon = dLat / Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  for (let i = 0; i <= steps; i++) {
    const a = (2 * Math.PI * (i % steps)) / steps;
    ring.push([+(lon + dLon * Math.cos(a)).toFixed(6), +(lat + dLat * Math.sin(a)).toFixed(6)]);
  }
  return { type: 'Polygon', coordinates: [ring] } as GeoJsonPolygon;
}

export class SkiAreaIndex {
  private areas: SkiAreaEntry[] = [];
  private byId = new Map<string, SkiAreaEntry>();
  private timer: NodeJS.Timeout | null = null;
  private fetching = false;
  readonly file: string;

  constructor(dataDir: string, private url: string | null, private log?: FastifyBaseLogger) {
    const dir = join(dataDir, 'ski-areas');
    this.file = join(dir, 'index.json');
    if (existsSync(this.file)) {
      try { this.set(JSON.parse(readFileSync(this.file, 'utf8')) as SkiAreaEntry[]); } catch (err) { log?.warn({ err }, 'ski area index unreadable'); }
    }
  }

  get size(): number { return this.areas.length; }

  set(areas: SkiAreaEntry[]): void {
    this.areas = areas;
    this.byId = new Map(areas.map((a) => [a.id, a]));
  }

  get(id: string): SkiAreaEntry | undefined { return this.byId.get(id); }

  /**
   * The ski area for the spot: a polygon containing it (the smallest), else
   * the one with the nearest boundary within [reachM] of it (a point-only
   * area's boundary is a circle of NEAR_M). The reach is a resort's buffer
   * plus the auto start margin, so the base village and ticket booth count.
   */
  at(lat: number, lon: number, reachM = 0): SkiAreaEntry | null {
    let best: SkiAreaEntry | null = null;
    let bestArea = Infinity;
    let near: SkiAreaEntry | null = null;
    let nearD = reachM;
    const dLat = reachM / 111_000;
    const dLon = dLat / Math.max(0.1, Math.cos((lat * Math.PI) / 180));
    for (const a of this.areas) {
      const [w, s, e, n] = a.bbox;
      if (lon < w - dLon || lon > e + dLon || lat < s - dLat || lat > n + dLat) continue;
      if (a.geometry) {
        if (inside(lon, lat, a.geometry)) {
          const area = (e - w) * (n - s);
          if (area < bestArea) { best = a; bestArea = area; }
        } else if (!best) {
          const d = distanceToEdge(lon, lat, a.geometry);
          if (d <= nearD) { near = a; nearD = d; }
        }
      } else {
        const d = Math.max(0, haversine(lat, lon, a.center[1], a.center[0]) - NEAR_M);
        if (d <= nearD) { near = a; nearD = d; }
      }
    }
    return best ?? near;
  }

  /** Fetches the file if it is missing or older than a week, then checks daily. */
  start(): void {
    if (!this.url) return;
    const check = () => {
      const age = existsSync(this.file) ? Date.now() - statSync(this.file).mtimeMs : Infinity;
      if (age >= REFRESH_MS) void this.refresh();
    };
    check();
    this.timer = setInterval(check, 24 * 3600_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async refresh(): Promise<void> {
    if (!this.url || this.fetching) return;
    this.fetching = true;
    try {
      this.log?.info({ url: this.url }, 'downloading the ski area index');
      const res = await fetch(this.url, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const areas = compact((await res.json()) as Raw);
      if (areas.length < 100) throw new Error(`only ${areas.length} ski areas; keeping the old index`);
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(areas));
      renameSync(tmp, this.file);
      this.set(areas);
      this.log?.info({ areas: areas.length }, 'ski area index updated');
    } catch (err) {
      this.log?.warn({ err }, 'ski area index download failed');
    } finally {
      this.fetching = false;
    }
  }
}
