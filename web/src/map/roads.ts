// Main roads and town names far beyond the mountain, under your own drive
// (ui/SkiDay.tsx). One file made by pipeline/roads.py.
import type { ExpressionSpecification, Map as MLMap } from 'maplibre-gl';
import url from '../generated/roads.json?url';

const SRC = 'roads-far';

/** Draws them under the layer [under]. [hide]: a town with a label of its own. Without signal the drive shows on its own. */
export async function addRoads(map: MLMap, under: string, hide = ''): Promise<void> {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    // Closed again meanwhile.
    if (map.getContainer().isConnected && map.getLayer(under)) add(map, { ...data, features: data.features.filter((f: GeoJSON.Feature) => !hide || f.properties?.name !== hide) }, under);
  } catch (e) {
    console.warn('roads', e);
  }
}

function add(map: MLMap, data: GeoJSON.FeatureCollection, under: string) {
  map.addSource(SRC, { type: 'geojson', data, maxzoom: 14, tolerance: 0.4 });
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
  });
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
  });
}
