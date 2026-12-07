// Town map (contract 0.9.5): the streets, buildings, water, parks and named
// places around the resort, from the package's town.pmtiles. Drawn quietly
// under the mountain, so the base village and the drive back to the lodging
// read as well as the runs. The aerial photos still cover the ski area; the
// town's shapes sit under them and its names on top.
import type { ExpressionSpecification, Map as MLMap } from 'maplibre-gl';

const SRC = 'town';
const BASE = ['town-landuse', 'town-water', 'town-waterway', 'town-buildings', 'town-roads-case', 'town-roads'];
const LABELS = ['town-road-names', 'town-pois', 'town-places'];

const ROAD_W = ['match', ['get', 'class'], 'motorway', 3.2, 'primary', 2.6, 'secondary', 2.2, 'tertiary', 1.8, 'street', 1.3, 'service', 0.8, 0.6] as ExpressionSpecification;

export function addTown(map: MLMap, url: string, minzoom = 11, maxzoom = 15) {
  removeTown(map);
  map.addSource(SRC, { type: 'vector', url: 'pmtiles://' + url, minzoom, maxzoom });
  const under = map.getLayer('imagery') ? 'imagery' : 'boundary-fill';
  const over = map.getLayer('boundary-glow') ? 'boundary-glow' : undefined;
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

export function removeTown(map: MLMap) {
  for (const id of [...LABELS, ...BASE]) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource(SRC)) map.removeSource(SRC);
}
