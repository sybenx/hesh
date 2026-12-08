// Town map (contract 0.9.5): the streets, buildings, water, parks and named
// places around the resort, from the package's town.pmtiles. Drawn quietly
// under the mountain, so the base village and the drive back to the lodging
// read as well as the runs. The aerial photos still cover the ski area; the
// town's shapes sit under them and its names on top, with the map's other names.
import type { ExpressionSpecification, Map as MLMap } from 'maplibre-gl';

const SRC = 'town';
const BASE = ['town-landuse', 'town-water', 'town-waterway', 'town-buildings', 'town-roads-case', 'town-roads', 'town-buildings-3d'];
/** The buildings standing up in 3D (contract 0.9.15: `height`, `min_height`). */
export const BUILDINGS_3D = 'town-buildings-3d';
/** A building's height when the package doesn't say (packages before 0.9.15). */
export const DEFAULT_BUILDING_M = 8;
/**
 * Buildings stand up only this close in: they matter where people are, and
 * at this zoom only a few hundred are in view, so the phone draws them
 * without slowing down. They fade in over half a zoom level.
 */
const BUILDINGS_3D_MINZOOM = 15;
const LABELS = ['town-road-names', 'town-pois', 'town-places'];

const ROAD_W = ['match', ['get', 'class'], 'motorway', 3.2, 'primary', 2.6, 'secondary', 2.2, 'tertiary', 1.8, 'street', 1.3, 'service', 0.8, 0.6] as ExpressionSpecification;

export function addTown(map: MLMap, url: string, minzoom = 11, maxzoom = 15) {
  removeTown(map);
  map.addSource(SRC, { type: 'vector', url: 'pmtiles://' + url, minzoom, maxzoom });
  const under = map.getLayer('imagery') ? 'imagery' : 'boundary-fill';
  // Names go with the other names, under the runs' and lifts' own (which
  // win where they meet). In 3D the map paints every flat layer into one
  // picture per tile; a name layer in the middle of them split that into
  // two, and cost phones a quarter of their frame rate.
  const over = firstSymbol(map);
  map.addLayer({
    id: 'town-landuse', type: 'fill', source: SRC, 'source-layer': 'landuse',
    paint: {
      'fill-color': ['match', ['get', 'class'], 'park', '#cfe0c3', 'grass', '#d9e6cc', 'parking', '#e3e3e0', 'commercial', '#ecdfd8', '#e6e4df'],
      'fill-opacity': 0.8,
    },
  }, under);
  map.addLayer({ id: 'town-water', type: 'fill', source: SRC, 'source-layer': 'water', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': '#b7d3e6' } }, under);
  map.addLayer({
    id: 'town-waterway', type: 'line', source: SRC, 'source-layer': 'water', filter: ['==', ['geometry-type'], 'LineString'],
    paint: { 'line-color': '#a9c9de', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.8, 15, 2.5] },
  }, under);
  map.addLayer({ id: 'town-buildings', type: 'fill', source: SRC, 'source-layer': 'buildings', minzoom: 14, paint: { 'fill-color': '#d6d2cb', 'fill-outline-color': '#c3beb6' } }, under);
  map.addLayer({
    id: 'town-roads-case', type: 'line', source: SRC, 'source-layer': 'roads', filter: ['!=', ['get', 'class'], 'path'],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#c9c5be', 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 11, ['*', ROAD_W, 0.6], 16, ['*', ROAD_W, 5]] },
  }, under);
  map.addLayer({
    id: 'town-roads', type: 'line', source: SRC, 'source-layer': 'roads',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['match', ['get', 'class'], 'motorway', '#f2d29b', 'primary', '#f7e3b5', 'path', '#b9b3a8', '#ffffff'],
      'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 11, ['*', ROAD_W, 0.4], 16, ['*', ROAD_W, 3.8]],
      'line-dasharray': ['case', ['==', ['get', 'class'], 'path'], ['literal', [2, 1.5]], ['literal', [1, 0]]],
    },
  }, under);
  // In 3D, tilted: the same footprints stood up to their height. Shown only
  // while the 3D ground is (map.ts groundForPitch), so flat maps never pay
  // for them. Above the ground layers, under every name.
  map.addLayer({
    id: BUILDINGS_3D, type: 'fill-extrusion', source: SRC, 'source-layer': 'buildings', minzoom: BUILDINGS_3D_MINZOOM,
    layout: { visibility: map.getTerrain() ? 'visible' : 'none' },
    paint: {
      'fill-extrusion-color': '#ddd8d0',
      'fill-extrusion-height': ['coalesce', ['get', 'height'], DEFAULT_BUILDING_M],
      'fill-extrusion-base': ['coalesce', ['get', 'min_height'], 0],
      'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], BUILDINGS_3D_MINZOOM, 0, BUILDINGS_3D_MINZOOM + 0.5, 0.85],
      'fill-extrusion-vertical-gradient': true,
    },
  }, over);
  const halo = { 'text-color': '#4b5260', 'text-halo-color': 'rgba(255,255,255,0.9)', 'text-halo-width': 1.4 };
  map.addLayer({
    id: 'town-road-names', type: 'symbol', source: SRC, 'source-layer': 'roads', minzoom: 14,
    filter: ['all', ['has', 'name'], ['!=', ['get', 'class'], 'path']],
    layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': ['inter-500'], 'text-size': 11, 'text-max-angle': 30 },
    paint: halo,
  }, over);
  map.addLayer({
    id: 'town-pois', type: 'symbol', source: SRC, 'source-layer': 'pois', minzoom: 15,
    filter: ['has', 'name'],
    layout: { 'text-field': ['get', 'name'], 'text-font': ['inter-500'], 'text-size': 11, 'text-max-width': 8, 'text-optional': true },
    paint: {
      ...halo,
      'text-color': ['match', ['get', 'class'], ['food', 'cafe', 'bar'], '#a0522d', 'lodging', '#5b4b8a', ['shop', 'grocery'], '#2f6f8f', '#5a6170'],
    },
  }, over);
  map.addLayer({
    id: 'town-places', type: 'symbol', source: SRC, 'source-layer': 'places', maxzoom: 15,
    layout: {
      'text-field': ['get', 'name'], 'text-font': ['inter-700'],
      'text-size': ['match', ['get', 'class'], 'town', 15, 'village', 13, 11],
      'text-letter-spacing': 0.04,
    },
    paint: { ...halo, 'text-color': '#30353f' },
  }, over);
}

/** The first name layer, so shapes added before it stay under every name. */
function firstSymbol(map: MLMap): string | undefined {
  return map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
}

/** 3D buildings on or off: on with the 3D ground under a tilted map (map.ts). */
export function showBuildings3d(map: MLMap, on: boolean) {
  if (!map.getLayer(BUILDINGS_3D)) return;
  const want = on ? 'visible' : 'none';
  if (map.getLayoutProperty(BUILDINGS_3D, 'visibility') !== want) map.setLayoutProperty(BUILDINGS_3D, 'visibility', want);
}

export function removeTown(map: MLMap) {
  for (const id of [...LABELS, ...BASE]) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource(SRC)) map.removeSource(SRC);
}
