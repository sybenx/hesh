// The TV show's own marks on the map (reel.ts): every track of the trip
// drawing itself in for the opener, the runs a replay is about, and every
// run ridden this trip. The day's usual tracks step aside while the trip's
// lines are up.
import type { ExpressionSpecification, GeoJSONSource } from 'maplibre-gl';
import { map } from './map';
import { baseFeature } from './status';

const LINES = 'reel-lines';
const TRAILS = 'reel-trails';
/** One layer per rider: a line's gradient (drawing in) can't take its color from the data. */
const MAX_RIDERS = 12;
const DAY_TRACKS = ['tracks-future', 'tracks-casing', 'tracks-walk', 'tracks-hop', 'tracks', 'tracks-edge-casing', 'tracks-edge'];

let colors: string[] = [];
/** Per color: its one line's times and how far along it is at each point (for drawAt). */
let timed: Array<{ t: number[]; along: number[] } | null> = [];

function ensure(): boolean {
  if (!map?.isStyleLoaded?.() && !map?.getLayer('runs')) return false;
  if (!map.getSource(TRAILS)) {
    map.addSource(TRAILS, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    // Under the riders' lines and the printed runs, like a highlighter: the run's own color stays readable, and the part still to ride shows.
    map.addLayer({
      id: TRAILS, type: 'line', source: TRAILS,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#ffc928', 'line-opacity': 0.55, 'line-blur': 2, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 5, 13, 9, 15, 16, 17, 28] },
    }, 'tracks-future');
  }
  if (!map.getSource(LINES)) {
    // Under every name, not just the runs': in 3D a line among the names
    // makes the map paint the ground twice.
    const names = map.getStyle().layers.find((l) => l.type === 'symbol')?.id ?? 'runs-label';
    map.addSource(LINES, { type: 'geojson', lineMetrics: true, data: { type: 'FeatureCollection', features: [] } });
    for (let i = 0; i < MAX_RIDERS; i++) {
      map.addLayer({
        id: `${LINES}-${i}`, type: 'line', source: LINES, filter: ['==', ['get', 'k'], i],
        layout: { 'line-join': 'round', 'line-cap': 'round', visibility: 'none' },
        paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3, 14, 5, 17, 8], 'line-opacity': 0.95, 'line-color': '#fff' },
      }, names);
    }
  }
  return true;
}

/** Every track of the trip, one line per rider and day (null clears them). */
export function setTripLines(lines: Array<{ color: string; coords: [number, number][]; t?: number[] }> | null) {
  if (!ensure()) return;
  const byColor: string[] = [];
  const feats: GeoJSON.Feature[] = [];
  const tl: typeof timed = [];
  for (const l of lines ?? []) {
    if (l.coords.length < 2) continue;
    let k = byColor.indexOf(l.color);
    if (k < 0) { if (byColor.length >= MAX_RIDERS) continue; k = byColor.push(l.color) - 1; tl[k] = l.t ? { t: l.t, along: alongOf(l.coords) } : null; }
    else tl[k] = null;
    feats.push({ type: 'Feature', properties: { k }, geometry: { type: 'LineString', coordinates: l.coords } });
  }
  colors = byColor;
  timed = tl;
  (map.getSource(LINES) as GeoJSONSource).setData({ type: 'FeatureCollection', features: feats });
  for (let i = 0; i < MAX_RIDERS; i++) map.setLayoutProperty(`${LINES}-${i}`, 'visibility', i < colors.length ? 'visible' : 'none');
  drawIn(lines ? 0 : 1);
  // The day's own tracks step aside while the trip's are up.
  for (const id of DAY_TRACKS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', lines ? 'none' : 'visible');
}

/** How far along every line is drawn, 0 to 1. */
export function drawIn(p: number) {
  if (!map?.getLayer(`${LINES}-0`)) return;
  const q = Math.max(0.0001, Math.min(0.999, p));
  colors.forEach((c, i) => {
    const g = ['interpolate', ['linear'], ['line-progress'], 0, c, q, c, q + 0.0001, 'rgba(0,0,0,0)', 1, 'rgba(0,0,0,0)'];
    map.setPaintProperty(`${LINES}-${i}`, 'line-gradient', (p >= 1 ? ['interpolate', ['linear'], ['line-progress'], 0, c, 1, c] : g) as ExpressionSpecification);
  });
}

/** How far along a line each point is, 0 to 1 (as the map measures it: flat distance). */
function alongOf(coords: [number, number][]): number[] {
  const out = [0];
  let d = 0;
  for (let i = 1; i < coords.length; i++) {
    const k = Math.cos((coords[i][1] * Math.PI) / 180);
    d += Math.hypot((coords[i][0] - coords[i - 1][0]) * k, coords[i][1] - coords[i - 1][1]);
    out.push(d);
  }
  return out.map((x) => (d > 0 ? x / d : 1));
}

/** Each rider's line drawn up to time T (lines given with their times). */
export function drawAt(T: number) {
  if (!map?.getLayer(`${LINES}-0`)) return;
  colors.forEach((c, i) => {
    const l = timed[i];
    let q = 1;
    if (l) {
      let lo = 0, hi = l.t.length - 1;
      if (T <= l.t[0]) q = 0;
      else if (T < l.t[hi]) {
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (l.t[m] <= T) lo = m; else hi = m; }
        const f = (T - l.t[lo]) / Math.max(1, l.t[hi] - l.t[lo]);
        q = l.along[lo] + (l.along[hi] - l.along[lo]) * f;
      }
    }
    q = Math.max(0.0001, Math.min(0.999, q));
    map.setPaintProperty(`${LINES}-${i}`, 'line-gradient', ['interpolate', ['linear'], ['line-progress'], 0, c, q, c, q + 0.0001, 'rgba(0,0,0,0)', 1, 'rgba(0,0,0,0)'] as ExpressionSpecification);
  });
}

/** Mark these mapped runs (by OSM id); none clears the mark. */
export function markTrails(osmIds: string[], strong = false) {
  if (!ensure()) return;
  // Strong: everything ridden, seen from far out, has to read as a map of its own.
  map.setPaintProperty(TRAILS, 'line-opacity', strong ? 0.9 : 0.55);
  map.setPaintProperty(TRAILS, 'line-width', (strong
    ? ['interpolate', ['linear'], ['zoom'], 11, 6, 13, 10, 15, 16, 17, 28]
    : ['interpolate', ['linear'], ['zoom'], 11, 5, 13, 9, 15, 16, 17, 28]) as ExpressionSpecification);
  const feats: GeoJSON.Feature[] = [];
  for (const id of osmIds) {
    const f = baseFeature('run', id);
    if (f?.geometry) feats.push({ type: 'Feature', properties: {}, geometry: f.geometry });
  }
  (map.getSource(TRAILS) as GeoJSONSource).setData({ type: 'FeatureCollection', features: feats });
}

/** Back to the plain map: no lines, no marks. */
export function clearReelLayer() {
  if (!map?.getSource(LINES)) return;
  setTripLines(null);
  markTrails([]);
}
