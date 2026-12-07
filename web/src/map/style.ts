// Map look. A clean neutral base so the map reads well with only a boundary;
// imagery and terrain sit underneath when the resort package has them.
import type { StyleSpecification, ExpressionSpecification, Map as MLMap } from 'maplibre-gl';

export const C = {
  bg: '#e8eaed',
  inside: '#f8f9fa',
  boundary: '#7b8594',
  label: '#2b3038',
  halo: '#ffffff',
  lift: '#363c47',
};

// North American trail colors, keyed by OSM piste:difficulty.
export const DIFFICULTY_COLOR: Record<string, string> = {
  novice: '#1f9d55',
  easy: '#1f9d55',
  intermediate: '#2368e1',
  advanced: '#1b1f26',
  expert: '#1b1f26',
  freeride: '#e07b00',
  extreme: '#d93025',
};
const UNKNOWN = '#8a929e';
/** Closed runs: pale grey, whatever their difficulty. */
const CLOSED_RUN = '#bcc2ca';
/** Closed lifts: grey and dashed. */
const CLOSED_LIFT = '#8a929e';

// Packages carry `piste:difficulty` and a plain `difficulty` copy.
const DIFF = ['coalesce', ['get', 'piste:difficulty'], ['get', 'difficulty'], ''];

export const diffColor: ExpressionSpecification = [
  'match', DIFF,
  ...Object.entries(DIFFICULTY_COLOR).flat(),
  UNKNOWN,
] as unknown as ExpressionSpecification;

type Filter = ExpressionSpecification;
// Run and lift status (contract 0.7), set as feature properties by map/status.ts.
const CLOSED = ['==', ['get', 'closed'], true] as unknown as ExpressionSpecification;
const LIFT_CLOSED = ['==', ['get', 'lstatus'], 'closed'] as unknown as ExpressionSpecification;
const RUN_WIDTH = ['interpolate', ['linear'], ['zoom'], 11, ['case', CLOSED, 0.8, 1.2], 14, ['case', CLOSED, 1.5, 2.4], 17, ['case', CLOSED, 3, 5]] as unknown as ExpressionSpecification;
const f = (e: unknown) => e as Filter;
// Runs come as lines (most) or areas (bowls, open slopes).
const IS_LINE = f(['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false]);
const IS_AREA = f(['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false]);
// Downhill when untagged; nordic, sled and the like get a quieter look.
const DOWNHILL = f(['any', ['!', ['has', 'piste:type']], ['==', ['get', 'piste:type'], 'downhill']]);
const FREERIDE = f(['==', DIFF, 'freeride']);
// Arrows along runs (downhill) and lifts (uphill) for the Trail map look: one
// small arrowhead per color, white-edged, drawn once at load (see createMap).
// The lines are turned to run downhill and up the lift first (map/facing.ts),
// which marks them `oriented`.
const ARROW_COLORS: Record<string, string> = {
  green: DIFFICULTY_COLOR.easy, blue: DIFFICULTY_COLOR.intermediate, black: DIFFICULTY_COLOR.advanced,
  orange: DIFFICULTY_COLOR.freeride, red: DIFFICULTY_COLOR.extreme, grey: UNKNOWN, closed: '#a4abb5', lift: C.lift,
};
const ARROW_PX = 3; // drawn at 3x, so they stay sharp when sized up with zoom

export function arrowImages(map: MLMap) {
  for (const [name, color] of Object.entries(ARROW_COLORS)) {
    const id = `arrow-${name}`;
    if (map.hasImage(id)) continue;
    // An arrowhead pointing along the line (+x), 14 x 14 px with its edge.
    const n = 14 * ARROW_PX, c = document.createElement('canvas');
    c.width = c.height = n;
    const g = c.getContext('2d')!;
    g.scale(ARROW_PX, ARROW_PX);
    g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(12.2, 7);
    g.lineTo(2.6, 2.2);
    g.lineTo(5.2, 7);
    g.lineTo(2.6, 11.8);
    g.closePath();
    g.strokeStyle = 'rgba(255,255,255,0.95)';
    g.lineWidth = 2.6;
    g.stroke();
    g.fillStyle = color;
    g.fill();
    map.addImage(id, g.getImageData(0, 0, n, n), { pixelRatio: ARROW_PX });
  }
}

const ORIENTED = f(['==', ['get', 'oriented'], true]);
const RUN_ARROW = f(['case', CLOSED, 'arrow-closed', ['match', DIFF, ['novice', 'easy'], 'arrow-green', 'intermediate', 'arrow-blue', ['advanced', 'expert'], 'arrow-black', 'freeride', 'arrow-orange', 'extreme', 'arrow-red', 'arrow-grey']]);

const LABEL_COLOR = f(['match', DIFF, ['novice', 'easy'], '#147a3f', 'intermediate', '#1a4fb0', ['freeride'], '#a35800', ['advanced', 'expert'], '#1b1f26', '#4a515c']);

export function baseStyle(glyphs: string): StyleSpecification {
  return {
    version: 8,
    glyphs,
    sources: {
      boundary: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      runs: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      lifts: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      stations: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      'trail-selected': { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      tracks: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, tolerance: 0.5 },
      'tracks-edge': { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      'tracks-tail': { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': C.bg } },
      // (imagery + hillshade get inserted here, before 'boundary-fill')
      { id: 'boundary-fill', type: 'fill', source: 'boundary', paint: { 'fill-color': C.inside, 'fill-opacity': 1 } },
      {
        id: 'boundary-glow', type: 'line', source: 'boundary',
        paint: { 'line-color': '#ffffff', 'line-width': 10, 'line-blur': 8, 'line-opacity': 0.9 },
      },
      {
        id: 'boundary-line', type: 'line', source: 'boundary',
        layout: { 'line-join': 'round' },
        paint: { 'line-color': C.boundary, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 15, 2], 'line-dasharray': [3, 2], 'line-opacity': 0.8 },
      },
      // Run areas: a light wash in the run's color.
      {
        id: 'runs-area', type: 'fill', source: 'runs',
        filter: f(['all', IS_AREA, DOWNHILL]),
        paint: { 'fill-color': diffColor, 'fill-opacity': 0.1 },
      },
      {
        id: 'runs-area-line', type: 'line', source: 'runs',
        filter: f(['all', IS_AREA, DOWNHILL]),
        paint: { 'line-color': diffColor, 'line-opacity': 0.45, 'line-width': 1 },
      },
      // Nordic trails, sled runs and other non-downhill pistes.
      {
        id: 'runs-other', type: 'line', source: 'runs',
        filter: f(['all', IS_LINE, ['!', DOWNHILL]]),
        paint: { 'line-color': '#7d8796', 'line-opacity': 0.7, 'line-dasharray': [1.5, 1.5], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.8, 15, 1.6] },
      },
      // A run or lift tapped on the map: a soft grey band under it.
      {
        id: 'trail-selected', type: 'line', source: 'trail-selected',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#1b1f26', 'line-opacity': 0.16, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 7, 15, 14, 17, 22] },
      },
      // Rider tracks, under the printed runs: a person's band in their color
      // with the run's own green, blue or black line down the middle (widths
      // and strength set in src/map/tracks.ts). Cut into one-minute pieces so
      // replay only swaps filters: pieces after the replay time are faint, the
      // piece under it is drawn exactly from 'tracks-edge'.
      {
        id: 'tracks-future', type: 'line', source: 'tracks',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        filter: ['>', ['get', 't1'], 1e15],
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.18, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1, 15, 2, 17, 3] },
      },
      {
        id: 'tracks-casing', type: 'line', source: 'tracks',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        filter: ['<=', ['get', 't1'], 1e15],
        // Each person's runs: a thick band for the current run, a thin faded line
        // for the rest of the day; not lifts, walks or hops.
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.3, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, ['match', ['get', 'kind'], ['lift', 'walk', 'hop'], 0, 1], 15, ['match', ['get', 'kind'], ['lift', 'walk', 'hop'], 0, 2], 17, ['match', ['get', 'kind'], ['lift', 'walk', 'hop'], 0, 3]] },
      },
      // Walking: a dotted line, like footsteps.
      {
        id: 'tracks-walk', type: 'line', source: 'tracks',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        filter: ['all', ['==', ['get', 'kind'], 'walk'], ['<=', ['get', 't1'], 1e15]],
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.85, 'line-dasharray': [0, 2], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.6, 15, 4, 17, 6] },
      },
      // Hopping the board across the flats: short wide ticks, like bounces.
      {
        id: 'tracks-hop', type: 'line', source: 'tracks',
        layout: { 'line-join': 'round', 'line-cap': 'butt' },
        filter: ['all', ['==', ['get', 'kind'], 'hop'], ['<=', ['get', 't1'], 1e15]],
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.85, 'line-dasharray': [0.4, 0.8], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 2.5, 15, 7, 17, 11] },
      },
      {
        id: 'tracks', type: 'line', source: 'tracks',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        filter: ['<=', ['get', 't1'], 1e15],
        // Only lifts get a solid line: a thin straight one. Runs are the highlighter alone.
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.9, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, ['case', ['==', ['get', 'kind'], 'lift'], 1.2, 0], 15, ['case', ['==', ['get', 'kind'], 'lift'], 2.2, 0], 17, ['case', ['==', ['get', 'kind'], 'lift'], 3.2, 0]] },
      },
      {
        id: 'tracks-edge-casing', type: 'line', source: 'tracks-edge',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 1, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3, 13, 5, 15, 10, 17, 16] },
      },
      // Live points since the last full redraw, folded in every few minutes.
      {
        id: 'tracks-tail-casing', type: 'line', source: 'tracks-tail',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 1, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3, 13, 5, 15, 10, 17, 16] },
      },
      {
        id: 'tracks-tail', type: 'line', source: 'tracks-tail',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.9, 'line-width': 0 },
      },
      {
        id: 'tracks-edge', type: 'line', source: 'tracks-edge',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.9, 'line-width': 0 },
      },
      // Runs: white casing, then the colored line.
      {
        id: 'runs-casing', type: 'line', source: 'runs',
        filter: f(['all', IS_LINE, DOWNHILL]),
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-opacity': ['case', CLOSED, 0.45, 0.9], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, ['case', CLOSED, 1.8, 2.5], 14, ['case', CLOSED, 3.2, 5], 17, ['case', CLOSED, 6, 10]] },
      },
      // Closed today (run status): pale grey, whatever the difficulty.
      {
        id: 'runs-closed', type: 'line', source: 'runs',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        filter: f(['all', IS_LINE, DOWNHILL, CLOSED]),
        paint: { 'line-color': CLOSED_RUN, 'line-opacity': 0.95, 'line-width': RUN_WIDTH },
      },
      {
        id: 'runs', type: 'line', source: 'runs',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        filter: f(['all', IS_LINE, DOWNHILL, ['!', FREERIDE], ['!', CLOSED]]),
        paint: { 'line-color': diffColor, 'line-opacity': 0.75, 'line-width': RUN_WIDTH },
      },
      {
        id: 'runs-freeride', type: 'line', source: 'runs',
        layout: { 'line-join': 'round' },
        filter: f(['all', IS_LINE, DOWNHILL, FREERIDE, ['!', CLOSED]]),
        paint: { 'line-color': diffColor, 'line-opacity': 0.75, 'line-dasharray': [2, 1.2], 'line-width': RUN_WIDTH },
      },
      // Groomed today: fine white ticks across the run, like fresh corduroy.
      {
        id: 'runs-groomed', type: 'line', source: 'runs',
        minzoom: 12.5,
        filter: f(['all', IS_LINE, ['==', ['get', 'groomed'], true]]),
        paint: { 'line-color': '#ffffff', 'line-opacity': 0.9, 'line-dasharray': [0.35, 1.1], 'line-width': ['interpolate', ['linear'], ['zoom'], 12.5, 1.6, 14, 2.4, 17, 5] },
      },
      // Lifts: a thin dark cable with tick marks, stations as dots.
      {
        id: 'lifts-casing', type: 'line', source: 'lifts',
        paint: { 'line-color': '#ffffff', 'line-opacity': ['case', LIFT_CLOSED, 0.4, 0.85], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3, 15, 5] },
      },
      {
        id: 'lifts', type: 'line', source: 'lifts',
        filter: f(['!', LIFT_CLOSED]),
        paint: { 'line-color': C.lift, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1, 15, 1.8] },
      },
      // Closed lifts: faint and dashed.
      {
        id: 'lifts-closed', type: 'line', source: 'lifts',
        filter: LIFT_CLOSED,
        paint: { 'line-color': CLOSED_LIFT, 'line-opacity': 0.8, 'line-dasharray': [2, 2], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.8, 15, 1.4] },
      },
      {
        id: 'lifts-ticks', type: 'line', source: 'lifts',
        filter: f(['!', LIFT_CLOSED]),
        minzoom: 13,
        paint: { 'line-color': C.lift, 'line-width': ['interpolate', ['linear'], ['zoom'], 13, 4, 16, 7], 'line-dasharray': [0.25, 8] },
      },
      {
        id: 'stations', type: 'circle', source: 'stations',
        minzoom: 12,
        paint: { 'circle-color': '#ffffff', 'circle-stroke-color': C.lift, 'circle-stroke-width': 1.6, 'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 2.5, 16, 4.5] },
      },
      // Which way runs and lifts go (Trail map look only): sparse arrowheads
      // in the run's color, more of them and bigger as you zoom in. Under the
      // labels, which win where they meet.
      {
        id: 'runs-arrows', type: 'symbol', source: 'runs',
        minzoom: 13,
        filter: f(['all', IS_LINE, DOWNHILL, ORIENTED]),
        layout: {
          visibility: 'none',
          'symbol-placement': 'line',
          'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 13, 150, 15, 190, 17, 240] as unknown as ExpressionSpecification,
          'icon-image': RUN_ARROW,
          'icon-size': ['interpolate', ['linear'], ['zoom'], 13, 0.8, 15, 1.05, 17, 1.3] as unknown as ExpressionSpecification,
          'icon-rotation-alignment': 'map',
          'icon-pitch-alignment': 'map',
          'icon-keep-upright': false,
          'icon-padding': 2,
        },
        paint: { 'icon-opacity': ['case', CLOSED, 0.75, 0.95] as unknown as ExpressionSpecification },
      },
      {
        id: 'lifts-arrows', type: 'symbol', source: 'lifts',
        minzoom: 12.5,
        filter: ORIENTED,
        layout: {
          visibility: 'none',
          'symbol-placement': 'line',
          'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 12.5, 220, 15, 280, 17, 340] as unknown as ExpressionSpecification,
          'icon-image': ['case', LIFT_CLOSED, 'arrow-closed', 'arrow-lift'] as unknown as ExpressionSpecification,
          'icon-size': ['interpolate', ['linear'], ['zoom'], 12.5, 0.8, 15, 1.05, 17, 1.3] as unknown as ExpressionSpecification,
          'icon-rotation-alignment': 'map',
          'icon-pitch-alignment': 'map',
          'icon-keep-upright': false,
          'icon-padding': 2,
        },
      },
      // Labels on top.
      {
        id: 'runs-label', type: 'symbol', source: 'runs',
        minzoom: 11.5,
        filter: IS_LINE,
        layout: {
          'symbol-placement': 'line',
          'symbol-spacing': 260,
          'text-field': ['format', ['get', 'name'], {}, ['case', CLOSED, '  · Closed', ''], { 'font-scale': 0.88 }] as unknown as ExpressionSpecification,
          'text-font': ['inter-500'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 11, 16, 13.5],
          'text-letter-spacing': 0.01,
          'text-max-angle': 35,
          'text-padding': 4,
          'text-offset': [0, -0.85],
        },
        paint: {
          'text-color': LABEL_COLOR,
          'text-halo-color': C.halo,
          'text-halo-width': 1.6,
          'text-opacity': ['case', CLOSED, 0.6, 1],
        },
      },
      {
        id: 'runs-area-label', type: 'symbol', source: 'runs',
        minzoom: 13,
        filter: f(['all', IS_AREA, DOWNHILL]),
        layout: {
          'symbol-placement': 'point',
          'text-field': ['get', 'name'],
          'text-font': ['inter-500'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 11, 16, 13.5],
          'text-max-width': 8,
          'text-padding': 4,
        },
        paint: { 'text-color': LABEL_COLOR, 'text-halo-color': C.halo, 'text-halo-width': 1.6 },
      },
      {
        id: 'lifts-label', type: 'symbol', source: 'lifts',
        minzoom: 12,
        layout: {
          'symbol-placement': 'line-center',
          // On hold or opening later: a word after the name.
          'text-field': ['format',
            ['get', 'name'], {},
            ['match', ['get', 'lstatus'], 'hold', '  · on hold', 'scheduled', '  · opens later', ''], { 'text-color': ['match', ['get', 'lstatus'], 'hold', '#b45309', '#1a4fb0'], 'font-scale': 0.92 },
          ],
          'text-font': ['inter-700'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 10.5, 16, 12.5],
          'text-letter-spacing': 0.04,
          'text-transform': 'uppercase',
          'text-offset': [0, -0.9],
          'text-max-angle': 30,
        },
        paint: { 'text-color': C.lift, 'text-halo-color': C.halo, 'text-halo-width': 1.6, 'text-opacity': ['case', LIFT_CLOSED, 0.5, 1] },
      },
    ],
  };
}
