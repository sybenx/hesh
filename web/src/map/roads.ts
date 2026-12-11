// The drive home (contract 0.9.26): main roads and town names far beyond the
// mountain, so someone on the highway can be seen on it. One file made by
// pipeline/roads.py, fetched the first time anyone is out there.
import type { ExpressionSpecification, GeoJSONSource } from 'maplibre-gl';
import url from '../generated/roads.json?url';
import { riderNow } from '../replay';
import { state } from '../store';
import { showingLive } from '../derive';
import { farFromResort, fitResort, map, uiPadding, whenLoaded } from './map';

const SRC = 'roads-far';
/** Close enough for the road and its turns, far enough to show the towns either side. */
const ROAD_ZOOM = 9.6;
/** No town close by: far enough out for the nearest ones to show. */
const EMPTY_ZOOM = 6.9;

let asked = false;
let wasLive = true;

/** Draw the roads once anyone is out on them. Called on every change. */
export function drawRoads() {
  // Looking back is about the mountain: nobody is on the road there.
  const live = showingLive();
  if (wasLive && !live && asked && farFromResort()) fitResort();
  wasLive = live;
  if (asked || state.tv) return;
  for (const ls of state.lastSeen.values()) if (ls.place?.lat != null) { asked = true; break; }
  if (asked) void load();
}

async function load() {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    await whenLoaded();
    const had = map.getSource(SRC) as GeoJSONSource | undefined;
    if (had) { had.setData(data); return; }
    add(data);
  } catch (e) {
    console.warn('roads', e);
    // No signal: again in a while.
    setTimeout(() => { asked = false; }, 20_000);
  }
}

function add(data: GeoJSON.FeatureCollection) {
  map.addSource(SRC, { type: 'geojson', data, maxzoom: 14, tolerance: 0.4 });
  // Under everything of the mountain's, its own streets included.
  const layers = map.getStyle().layers;
  const under = layers[1]?.id;
  // With the other names: a name layer lower down costs 3D its speed (map/town.ts).
  const over = layers.find((l) => l.type === 'symbol')?.id;
  const line = ['==', ['geometry-type'], 'LineString'] as ExpressionSpecification;
  const w = ['match', ['get', 'class'], 'motorway', 1.5, 'trunk', 1.15, 0.8] as ExpressionSpecification;
  const width = (k: number, extra: number) => ['interpolate', ['linear'], ['zoom'], 5, ['+', ['*', w, 0.8 * k], extra], 9, ['+', ['*', w, 2.2 * k], extra], 14, ['+', ['*', w, 5 * k], extra]] as ExpressionSpecification;
  const order = { 'line-cap': 'round' as const, 'line-join': 'round' as const, 'line-sort-key': ['match', ['get', 'class'], 'motorway', 2, 'trunk', 1, 0] as ExpressionSpecification };
  map.addLayer({ id: 'far-roads-case', type: 'line', source: SRC, filter: line, layout: order, paint: { 'line-color': ['match', ['get', 'class'], 'motorway', '#c98f3c', '#b9b6af'], 'line-width': width(1, 1.6) } }, under);
  map.addLayer({ id: 'far-roads', type: 'line', source: SRC, filter: line, layout: order, paint: { 'line-color': ['match', ['get', 'class'], 'motorway', '#f6c777', 'trunk', '#fbe6b4', '#ffffff'], 'line-width': width(1, 0) } }, under);
  const ink = { 'text-color': '#30353f', 'text-halo-color': 'rgba(255,255,255,0.95)', 'text-halo-width': 1.6 };
  map.addLayer({
    id: 'far-road-names', type: 'symbol', source: SRC, minzoom: 7, filter: ['all', line, ['has', 'ref']],
    layout: { 'symbol-placement': 'line', 'symbol-spacing': 260, 'text-field': ['get', 'ref'], 'text-font': ['inter-500'], 'text-size': 11, 'text-rotation-alignment': 'viewport' },
    paint: { ...ink, 'text-color': '#5a6170' },
  }, over);
  // The town's spot, its name above: someone there doesn't cover it.
  const towns = ['all', ['==', ['geometry-type'], 'Point'], ['any', ['==', ['get', 'class'], 'city'], ['all', ['==', ['get', 'class'], 'town'], ['>=', ['zoom'], 6.5]], ['>=', ['zoom'], 9]]] as ExpressionSpecification;
  map.addLayer({ id: 'far-place-dots', type: 'circle', source: SRC, maxzoom: 13, filter: towns, paint: { 'circle-radius': 2.6, 'circle-color': '#ffffff', 'circle-stroke-color': '#30353f', 'circle-stroke-width': 1.4 } }, under);
  map.addLayer({
    id: 'far-places', type: 'symbol', source: SRC, maxzoom: 13,
    filter: towns,
    layout: {
      'text-field': ['get', 'name'], 'text-font': ['inter-700'],
      'text-size': ['match', ['get', 'class'], 'city', 15, 'town', 13.5, 12],
      'text-anchor': 'bottom', 'text-offset': [0, -1.25],
      'symbol-sort-key': ['-', 0, ['get', 'pop']],
    },
    paint: ink,
  }, over);
}

/** Out on the road (0.9.25), and where: the group's map can show them there. */
export function onRoad(id: string): { lon: number; lat: number; empty: boolean } | null {
  const n = riderNow(id);
  return n.look === 'away' && n.ls?.place?.lat != null && n.pos ? { ...n.pos, empty: !n.ls.place.name } : null;
}

/** The map goes to someone out on the road: them, the road, the towns around them. */
export function showOnRoad(p: { lon: number; lat: number; empty?: boolean }, keepZoom = false) {
  const pad = uiPadding();
  map.easeTo({ center: [p.lon, p.lat], zoom: keepZoom ? map.getZoom() : p.empty ? EMPTY_ZOOM : ROAD_ZOOM, pitch: 0, bearing: 0, offset: [(pad.left - pad.right) / 2, (pad.top - pad.bottom) / 2], duration: 1200, freezeElevation: true });
}
