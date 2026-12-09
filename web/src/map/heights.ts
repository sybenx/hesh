// How high everyone is inside a building (contract 0.9.15). Phones send their
// barometer readings (LastSeen.pressure); two readings taken a few minutes
// apart differ by height alone, the weather cancels out. So next to someone
// in the same lodge the map can say "Mom · 23 ft above you", and in 3D, tilted,
// it draws each person at their height inside the building.
//
// GPS altitude indoors is tens of feet off, so it is never used here. Readings
// older than `height_recent_s` (Tunables) say nothing about which floor
// someone is on now, and are left out.
import maplibregl from 'maplibre-gl';
import type { RiderNow } from '../replay';
import { serverNow, state } from '../store';
import { fmt } from '../ui/format';
import { TERRAIN_EXAGGERATION } from './cables';
import { map } from './map';
import { BUILDINGS_3D, DEFAULT_BUILDING_M } from './town';

// Display heuristics (how the map is drawn), not tracker tunables.
/** Someone this close to a building's walls (plus their fix's accuracy, capped) counts as in it or right by it. */
const NEAR_BUILDING_M = 12;
const ACC_CAP_M = 20;
/** Where the map has no building around either of them: two people still, this close... */
const CLOSE_M = 25;
/** ...and at least this far apart in height (about a floor) get a label too. */
const MEANINGFUL_M = 3;
/** Closer in height than this reads as the same height (phones' barometers differ by about this much). */
const SAME_M = 1.5;
/** Faster than this (m/s) is skiing, not standing in a building. */
const STILL_MPS = 1.5;
/** A phone is carried about this high above the floor. */
const POCKET_M = 1;
/** Buildings are looked up only from this zoom (the town map has them from 14). */
const MIN_ZOOM = 14;

/** Standard atmosphere: altitude in m for a pressure in hPa. Only differences are used. */
export function pressureAltitude(hPa: number): number {
  return 44330 * (1 - Math.pow(hPa / 1013.25, 1 / 5.255));
}

/** "23 ft above you", "12 ft below you", "same height as you". */
export function heightWords(diffM: number): string {
  if (Math.abs(diffM) < SAME_M) return 'same height as you';
  return `${fmt.height(Math.abs(diffM))} ${diffM > 0 ? 'above' : 'below'} you`;
}

/** The rider's latest barometer reading as a height, when it is recent enough to compare. */
function readingOf(now: RiderNow): number | null {
  const r = now.ls?.pressure;
  if (!r || !(r.p > 0)) return null;
  if (now.look !== 'riding' && now.look !== 'paused') return null;
  const recentMs = (state.tunables?.height_recent_s ?? 420) * 1000;
  if (serverNow() - r.t > recentMs) return null;
  return pressureAltitude(r.p);
}

interface Building { key: string; center: [number, number]; height: number; inside: boolean }

/** Meters per degree, near enough for a few dozen meters. */
const M_PER_DEG = 111_320;
const metersBetween = (a: { lon: number; lat: number }, b: { lon: number; lat: number }) =>
  Math.hypot((a.lon - b.lon) * M_PER_DEG * Math.cos((a.lat * Math.PI) / 180), (a.lat - b.lat) * M_PER_DEG);

function ringsOf(g: GeoJSON.Geometry): number[][][] {
  if (g.type === 'Polygon') return g.coordinates;
  if (g.type === 'MultiPolygon') return g.coordinates.flat();
  return [];
}

function insideRing(x: number, y: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance in m from a point to a ring's edge (in a local flat frame around the point). */
function edgeDistance(p: { lon: number; lat: number }, ring: number[][]): number {
  const kx = M_PER_DEG * Math.cos((p.lat * Math.PI) / 180), ky = M_PER_DEG;
  let best = Infinity;
  for (let i = 0; i + 1 < ring.length; i++) {
    const ax = (ring[i][0] - p.lon) * kx, ay = (ring[i][1] - p.lat) * ky;
    const bx = (ring[i + 1][0] - p.lon) * kx, by = (ring[i + 1][1] - p.lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const u = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(ax + u * dx, ay + u * dy));
  }
  return best;
}

// The building at a spot, kept while the spot, the zoom and the loaded town tiles stay the same.
const buildingCache = new Map<string, { k: string; v: Building | null }>();
let townGen = 0;
let watching = false;

/** The building a person is in or right by, from the town map's footprints; null when none (or none loaded). */
function buildingNear(id: string, pos: { lon: number; lat: number }, acc: number | null | undefined): Building | null {
  if (!map || map.getZoom() < MIN_ZOOM || !map.getLayer('town-buildings')) return null;
  if (!watching) {
    watching = true;
    map.on('sourcedata', (e) => { if (e.sourceId === 'town' && e.isSourceLoaded) townGen++; });
  }
  const reach = NEAR_BUILDING_M + Math.min(acc ?? 0, ACC_CAP_M);
  const k = `${pos.lon.toFixed(6)},${pos.lat.toFixed(6)},${Math.round(reach)},${Math.floor(map.getZoom())},${townGen}`;
  const hit = buildingCache.get(id);
  if (hit && hit.k === k) return hit.v;
  let best: Building | null = null, bestD = Infinity;
  const c = map.project([pos.lon, pos.lat]);
  // The box around the spot that `reach` covers on screen (east and north, the larger).
  const east = map.project([pos.lon + reach / (M_PER_DEG * Math.cos((pos.lat * Math.PI) / 180)), pos.lat]);
  const north = map.project([pos.lon, pos.lat + reach / M_PER_DEG]);
  const r = Math.max(4, Math.hypot(east.x - c.x, east.y - c.y), Math.hypot(north.x - c.x, north.y - c.y));
  const found = map.queryRenderedFeatures([[c.x - r, c.y - r], [c.x + r, c.y + r]], { layers: ['town-buildings'] });
  for (const f of found) {
    const rings = ringsOf(f.geometry);
    if (!rings.length) continue;
    const outer = rings[0];
    const inside = insideRing(pos.lon, pos.lat, outer);
    const d = inside ? 0 : Math.min(...rings.map((ring) => edgeDistance(pos, ring)));
    if (d > reach || d >= bestD) continue;
    let x = 0, y = 0;
    for (const p of outer) { x += p[0]; y += p[1]; }
    const center: [number, number] = [x / outer.length, y / outer.length];
    const h = f.properties?.height;
    best = { key: `${center[0].toFixed(5)},${center[1].toFixed(5)}`, center, height: typeof h === 'number' && h > 0 ? h : DEFAULT_BUILDING_M, inside };
    bestD = d;
  }
  buildingCache.set(id, { k, v: best });
  return best;
}

export interface RiderHeight {
  /** "23 ft above you": on this dot's tag. */
  words: string | null;
  /** In 3D: draw the dot this many meters above the ground under `base` (the building's middle). */
  lift: { m: number; base: [number, number] } | null;
}

interface Candidate { id: string; now: RiderNow; alt: number; b: Building | null; still: boolean }

/** The 3D ground's height at a spot in real meters, or null without 3D ground. */
function groundAt(lngLat: [number, number]): number | null {
  const e = map.queryTerrainElevation(lngLat);
  return e == null ? null : e / TERRAIN_EXAGGERATION;
}

/**
 * Heights for everyone with a recent reading: the words for their tag
 * (relative to you, only next to you in the same building, or close by
 * and a floor apart), and in 3D how high to draw those inside a building.
 */
export function riderHeights(riders: Array<{ id: string; now: RiderNow }>): Map<string, RiderHeight> {
  const out = new Map<string, RiderHeight>();
  if (!map) return out;
  const cands: Candidate[] = [];
  for (const { id, now } of riders) {
    if (!now.pos) continue;
    const alt = readingOf(now);
    if (alt == null) continue;
    const still = now.look === 'paused' || (now.spd ?? 0) < STILL_MPS;
    // Skiing past a building is not being in it.
    const b = still ? buildingNear(id, now.pos, now.ls?.fix?.acc) : null;
    cands.push({ id, now, alt, b, still });
  }
  if (!cands.length) return out;

  const myId = state.tv ? null : state.me?.rider.id ?? null;
  const me = cands.find((c) => c.id === myId) ?? null;
  for (const c of cands) {
    let words: string | null = null;
    if (me && c !== me) {
      const sameBuilding = !!c.b && !!me.b && c.b.key === me.b.key;
      const diff = c.alt - me.alt;
      // A building the map doesn't have: close by, both still, a floor apart. Never
      // next to a mapped one (someone on the deck outside is not "below you").
      const closeBy = !c.b && !me.b && c.still && me.still && metersBetween(c.now.pos!, me.now.pos!) <= CLOSE_M && Math.abs(diff) >= MEANINGFUL_M;
      if (sameBuilding || closeBy) words = heightWords(diff);
    }
    out.set(c.id, { words, lift: null });
  }

  // 3D, tilted: people inside a building drawn at their height in it. Only
  // differences are known, so the lowest of the people in or right by it
  // stands on the ground (outside, the ground where they are; inside, the
  // ground floor), and the others are that much higher.
  if (!map.getTerrain() || map.getLayoutProperty(BUILDINGS_3D, 'visibility') === 'none') return out;
  const byBuilding = new Map<string, Candidate[]>();
  for (const c of cands) if (c.b) byBuilding.set(c.b.key, [...(byBuilding.get(c.b.key) ?? []), c]);
  for (const group of byBuilding.values()) {
    const b = group[0].b!;
    const base = groundAt(b.center);
    if (base == null) continue;
    const low = group.reduce((a, c) => (c.alt < a.alt ? c : a));
    const lowGround = low.b!.inside ? base : groundAt([low.now.pos!.lon, low.now.pos!.lat]);
    if (lowGround == null) continue;
    for (const c of group) {
      if (!c.b!.inside) continue;
      const m = Math.max(0, Math.min(lowGround + POCKET_M + (c.alt - low.alt) - base, b.height + 3));
      out.get(c.id)!.lift = { m, base: b.center };
    }
  }
  return out;
}

/**
 * Where on screen a dot at `lngLat` would be, raised `m` meters above the 3D
 * ground under `base`, relative to where MapLibre draws it (on the ground under
 * itself). Null when it can't tell (no 3D ground).
 */
export function liftOffset(lngLat: [number, number], lift: { m: number; base: [number, number] }): [number, number] | null {
  const ground = map.queryTerrainElevation(lift.base);
  if (ground == null) return null;
  return raisedOffset(lngLat, ground + lift.m);
}

/**
 * Where on screen a dot at `lngLat` would be at `elevation` (map elevation
 * units, as queryTerrainElevation gives them), relative to where MapLibre
 * draws it (on the ground under itself). Null when it can't tell.
 */
export function raisedOffset(lngLat: [number, number], elevation: number): [number, number] | null {
  // MapLibre 5.24's own projection (pinned version): a point at a height above the map.
  const tr = map.transform as unknown as {
    coordinatePoint?: (c: maplibregl.MercatorCoordinate, elevation: number, matrix: unknown) => { x: number; y: number };
    _pixelMatrix3D?: unknown;
  };
  if (typeof tr.coordinatePoint !== 'function' || !tr._pixelMatrix3D) return null;
  const up = tr.coordinatePoint(maplibregl.MercatorCoordinate.fromLngLat(lngLat), elevation, tr._pixelMatrix3D);
  const at = map.project(lngLat);
  if (!Number.isFinite(up.x) || !Number.isFinite(up.y)) return null;
  return [up.x - at.x, up.y - at.y];
}
