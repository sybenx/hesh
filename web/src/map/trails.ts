// Tapping a run or lift on the map (TrailCard): which one was tapped, the
// band that marks it, and the lift that gets you to the top of a run.
import type { GeoJSONSource, PointLike } from 'maplibre-gl';
import { absUrl, type ResortPackage } from '../api';
import type { TrailPick } from '../store';
import { map } from './map';
import { baseFeature, baseLiftFeatures, liftStatusOf } from './status';
import { cableAt, cablesShown, selectCable } from './cables';

const RUN_LAYERS = ['runs', 'runs-closed', 'runs-freeride', 'runs-other', 'runs-area', 'runs-label'];
const LIFT_LAYERS = ['lifts', 'lifts-closed', 'lifts-label'];

function lines(g: GeoJSON.Geometry | null | undefined): [number, number][][] {
  if (!g) return [];
  if (g.type === 'LineString') return [g.coordinates as [number, number][]];
  if (g.type === 'MultiLineString') return g.coordinates as [number, number][][];
  if (g.type === 'Polygon') return [g.coordinates[0] as [number, number][]];
  if (g.type === 'MultiPolygon') return g.coordinates.map((p) => p[0] as [number, number][]);
  return [];
}

/** The run or lift drawn under a tap, if any (lifts win: they are thin and on top). */
export function trailAt(point: { x: number; y: number }, px = 12): TrailPick | null {
  if (!map?.getLayer('runs')) return null;
  // In 3D a lift's cable hangs above its line on the ground: a tap on the cable picks it.
  const cable = cableAt(point, px);
  const lift = cable ? baseFeature('lift', cable) : null;
  if (lift && typeof lift.properties?.name === 'string' && lift.properties.name) {
    return { kind: 'lift', osmId: cable, name: lift.properties.name, difficulty: null, coords: lines(lift.geometry).flat() };
  }
  const box: [PointLike, PointLike] = [[point.x - px, point.y - px], [point.x + px, point.y + px]];
  for (const [kind, layers] of [['lift', LIFT_LAYERS], ['run', RUN_LAYERS]] as const) {
    const ls = layers.filter((l) => map.getLayer(l));
    const hits = map.queryRenderedFeatures(box, { layers: ls });
    // A link between open runs (0.9.21) stands for the open run it leads into.
    const link = kind === 'run' ? hits.find((h) => h.properties?.link && h.properties.to) : undefined;
    const f = link ?? hits.find((h) => typeof h.properties?.name === 'string' && h.properties.name);
    if (!f) continue;
    const osmId = link ? String(link.properties!.to) : f.properties?.osm_id != null ? String(f.properties.osm_id) : null;
    // The whole feature as loaded (the drawn one is cut into tiles).
    const full = osmId ? baseFeature(kind, osmId) : null;
    const props = (full?.properties ?? f.properties) as Record<string, unknown>;
    const diff = (props['piste:difficulty'] ?? props.difficulty ?? null) as string | null;
    return {
      kind,
      osmId,
      name: String(props.name),
      difficulty: diff,
      coords: lines(full?.geometry ?? f.geometry).flat(),
    };
  }
  return null;
}

/** Mark a run or lift on the map (or clear the mark). */
export function highlightTrail(t: TrailPick | null) {
  const src = map?.getSource('trail-selected') as GeoJSONSource | undefined;
  if (!src) return;
  selectCable(t?.kind === 'lift' ? t.osmId : null);
  // A lift in 3D is marked on its cable, not on the ground under it.
  const onCable = t?.kind === 'lift' && t.osmId != null && cablesShown();
  const full = t?.osmId && !onCable ? baseFeature(t.kind, t.osmId) : null;
  const geom: GeoJSON.Geometry | null = full?.geometry ?? (t && !onCable && t.coords.length > 1 ? { type: 'LineString', coordinates: t.coords } : null);
  src.setData({ type: 'FeatureCollection', features: geom ? [{ type: 'Feature', properties: {}, geometry: geom }] : [] });
}

function meters(a: [number, number], b: [number, number]): number {
  const dy = (b[1] - a[1]) * 111_320;
  const dx = (b[0] - a[0]) * 111_320 * Math.cos((a[1] * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

// access.json (contract 0.8): for each run, the lifts that lead to it, best first.
let access: { resortId: string; runs: Record<string, string[]> } | null = null;

/** Load the package's access file, when it has one. */
export async function loadAccess(pkg: ResortPackage) {
  access = null;
  const f = pkg.files.access;
  if (!f) return;
  try {
    const res = await fetch(absUrl(f.url));
    if (!res.ok) return;
    const j = await res.json();
    if (j && typeof j.runs === 'object') access = { resortId: pkg.resort.id, runs: j.runs };
  } catch (e) { console.warn('access', e); }
}

/** The lift that gets you to a run: from the package's access file, else the lift whose top is nearest the run's top. */
export function liftToTop(run: TrailPick, maxM = 450): { name: string; osmId: string | null; status: string | null } | null {
  if (access && run.osmId) {
    // The server worked it out from the whole map; a run it left out has no lift to it.
    for (const id of access.runs[run.osmId] ?? []) {
      const f = baseFeature('lift', id);
      const name = f?.properties?.name;
      if (typeof name === 'string' && name) return { name, osmId: id, status: liftStatusOf(id) };
    }
    return null;
  }
  const top = run.coords[0];
  if (!top) return null;
  let near: { name: string; osmId: string | null; d: number } | null = null;
  for (const f of baseLiftFeatures()) {
    const name = f.properties?.name;
    if (typeof name !== 'string' || !name) continue;
    for (const l of lines(f.geometry)) {
      const end = l[l.length - 1];
      if (!end) continue;
      const d = meters(top, end);
      if (d <= maxM && (!near || d < near.d)) near = { name, osmId: f.properties?.osm_id != null ? String(f.properties.osm_id) : null, d };
    }
  }
  return near ? { name: near.name, osmId: near.osmId, status: liftStatusOf(near.osmId) } : null;
}
