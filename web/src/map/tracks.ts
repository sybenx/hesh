// Rider tracks.
//
// - 'tracks': the settled day, cut into one-minute pieces and thinned out.
//   Rebuilt only when a day loads, a top-up lands, or the live tail is
//   folded in (every few minutes).
// - 'tracks-tail': live points since that rebuild; tiny, redrawn per ping.
// - 'tracks-edge': in replay, the piece under the slider drawn exactly up to
//   the replay time.
// Replay only swaps layer filters, at most four times a second while
// dragging, with the final value always applied.
import type { GeoJSONSource, ExpressionSpecification, FilterSpecification } from 'maplibre-gl';
import { drawFrom, idxAt, riderNow, trackAt } from '../replay';
import { isLive, state, viewT } from '../store';
import { map } from './map';
import type { Segment } from '../api';

const PIECE_MS = 60_000;
const GAP_MS = 10 * 60_000;
const MIN_STEP_M = 4;
const FOLD_POINTS = 600;
const FOLD_MS = 3 * 60_000;

/** What a stretch of track was: a run, a lift, standing around (not drawn),
 *  or not sorted yet (the last few minutes, drawn like a run). */
type Kind = 'run' | 'lift' | 'walk' | 'hop' | 'idle' | 'none';

/** Walks a rider's segments in time order alongside their fixes. */
function runKey(g: Segment): string {
  return g.osm_id ?? g.name ?? String(g.start);
}

function segmentWalker(segs: Segment[] | undefined) {
  const list = segs ?? [];
  let k = 0;
  return (t: number): Segment | null => {
    while (k < list.length && list[k].end <= t) k++;
    const s = list[k];
    return s && s.start <= t ? s : null;
  };
}

/** How many points of each rider's track the 'tracks' source holds. */
const drawn = new Map<string, number>();
let lastFull = 0;

function farEnough(lon1: number, lat1: number, lon2: number, lat2: number): boolean {
  const dy = (lat2 - lat1) * 111_320;
  const dx = (lon2 - lon1) * 111_320 * Math.cos((lat1 * Math.PI) / 180);
  return dx * dx + dy * dy >= MIN_STEP_M * MIN_STEP_M;
}

export function drawTracks() {
  const src = map?.getSource('tracks') as GeoJSONSource | undefined;
  if (!src) return;
  const features: GeoJSON.Feature[] = [];
  drawn.clear();
  for (const [id, tr] of state.tracks) {
    const rider = state.riders.get(id);
    drawn.set(id, tr.t.length);
    if (!rider || tr.t.length < 2) continue;
    const from = drawFrom(id);
    const i0 = from === -Infinity ? 0 : Math.max(0, idxAt(tr.t, from) + 1);
    if (i0 >= tr.t.length - 1) continue;
    const segs = state.segments.get(id) ?? [];
    const segAt = segmentWalker(segs);
    // Their current run: the latest one and anything since (from its start).
    const runs = segs.filter((g) => g.type === 'run');
    const recentFrom = runs.length ? runs[runs.length - 1].start : -Infinity;
    // The same run done more than once draws once: only its latest lap counts.
    const lastLap = new Map<string, number>();
    for (const g of runs) lastLap.set(runKey(g), g.start);
    let seg: Segment | null = null;
    let line: [number, number][] = [];
    let t0 = tr.t[i0];
    let tLast = t0;
    let kind: Kind = 'none';
    const flush = () => {
      if (kind === 'idle' || line.length < 2) return;
      // A lift is a straight line from where it started to where it got to.
      const coordinates = kind === 'lift' ? [line[0], line[line.length - 1]] : line;
      const dup = seg?.type === 'run' && lastLap.get(runKey(seg)) !== seg.start ? 1 : 0;
      const seg0 = seg ? seg.start : t0;
      const seg1 = seg ? seg.end : Number.MAX_SAFE_INTEGER;
      features.push({ type: 'Feature', properties: { rider: id, color: rider.color, kind, t0, t1: tLast, seg0, seg1, dup, recent: tLast >= recentFrom ? 1 : 0 }, geometry: { type: 'LineString', coordinates } });
    };
    const n = tr.t.length;
    for (let i = i0; i < n; i++) {
      const t = tr.t[i];
      const p: [number, number] = [tr.lon[i], tr.lat[i]];
      const g = segAt(t);
      const k: Kind = g ? g.type as Kind : 'none';
      if (i > i0 && t - tr.t[i - 1] > GAP_MS) {
        flush();
        line = [p]; t0 = t; tLast = t; kind = k; seg = g;
        continue;
      }
      if (i === i0) { kind = k; seg = g; }
      if (k !== kind || g !== seg) {
        // A new stretch starts where the last one ended, so the line stays joined.
        flush();
        line = kind === 'idle' || k === 'idle' ? [p] : [line[line.length - 1] ?? p, p];
        t0 = t; tLast = t; kind = k; seg = g;
        continue;
      }
      const prev = line[line.length - 1];
      const endOfPiece = t - t0 >= PIECE_MS || i === n - 1;
      // Thin out fixes that barely moved (lifts, standing still at 1 Hz).
      if (!prev || endOfPiece || farEnough(prev[0], prev[1], p[0], p[1])) line.push(p);
      tLast = t;
      if (t - t0 >= PIECE_MS && i < n - 1) {
        flush();
        // Next piece starts where this one ended, so the line stays joined.
        line = [p]; t0 = t;
      }
    }
    flush();
  }
  src.setData({ type: 'FeatureCollection', features });
  (map.getSource('tracks-tail') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: [] });
  lastFull = Date.now();
  lastT = NaN;
  lastEdgeT = NaN;
  updateTrackTime();
}

/** New live points since the last full draw; folds them in now and then. */
export function drawTail() {
  const src = map?.getSource('tracks-tail') as GeoJSONSource | undefined;
  if (!src) return;
  let total = 0;
  const features: GeoJSON.Feature[] = [];
  for (const [id, tr] of state.tracks) {
    const rider = state.riders.get(id);
    const start = drawFrom(id);
    const from = Math.max(0, (drawn.get(id) ?? 0) - 1, start === -Infinity ? 0 : idxAt(tr.t, start) + 1);
    if (!rider || tr.t.length - from < 2) continue;
    const coords: [number, number][] = [];
    for (let i = from; i < tr.t.length; i++) {
      if (i > from && tr.t[i] - tr.t[i - 1] > GAP_MS) {
        if (coords.length > 1) features.push({ type: 'Feature', properties: { rider: id, color: rider.color }, geometry: { type: 'LineString', coordinates: coords.splice(0) } });
        coords.length = 0;
      }
      coords.push([tr.lon[i], tr.lat[i]]);
    }
    total += tr.t.length - from;
    if (coords.length > 1) features.push({ type: 'Feature', properties: { rider: id, color: rider.color }, geometry: { type: 'LineString', coordinates: coords } });
  }
  if (total > FOLD_POINTS || Date.now() - lastFull > FOLD_MS) { drawTracks(); return; }
  src.setData({ type: 'FeatureCollection', features });
}

/** Live: the line runs on from the last position to the gliding dot. */
export function drawLiveEdge() {
  const src = map?.getSource('tracks-edge') as GeoJSONSource | undefined;
  if (!src || !(isLive() && state.date === state.today)) return;
  const edge: GeoJSON.Feature[] = [];
  for (const [id, tr] of state.tracks) {
    const rider = state.riders.get(id);
    const n = tr.t.length - 1;
    if (!rider || n < 0) continue;
    const now = riderNow(id);
    if (now.look !== 'riding' || !now.pos) continue;
    const from: [number, number] = [tr.lon[n], tr.lat[n]];
    if (from[0] === now.pos.lon && from[1] === now.pos.lat) continue;
    edge.push({ type: 'Feature', properties: { rider: id, color: rider.color }, geometry: { type: 'LineString', coordinates: [from, [now.pos.lon, now.pos.lat]] } });
  }
  src.setData({ type: 'FeatureCollection', features: edge });
}

/** The time the filters were last set to (whole minutes while looking back). */
let lastT = NaN;
/** The time the edge was last drawn up to. */
let lastEdgeT = NaN;
/** How often a playing replay redraws the line to the dot (ms). */
const EDGE_EVERY_MS = 50;
let edgeAt = 0;
let edgeTimer: number | null = null;
/** The map's own edge line has something on it. */
let edgeOnMap = true;
/**
 * How the edge is drawn: 'map' on the map; 'gap' playing in 3D, on the map
 * twice a second with the stretch since then to the dot over it; 'tv' all of
 * it over the map; 'live' none (drawLiveEdge).
 */
type EdgeMode = 'map' | 'gap' | 'tv' | 'live';
let lastMode: EdgeMode | undefined;
/** Playing in 3D: how often the map's edge catches up with the dots (ms). */
const EDGE_GAP_MS = 500;
/** The time the map's edge was last asked to reach, and the time it shows (its data applied). */
let pendingT = NaN;
let mapShownT = NaN;

// ------------------------------------------------- the edge over the map (playing in 3D, the TV)
//
// In 3D, MapLibre paints the flat layers onto the ground as pictures and
// keeps them while the camera moves. Any change to a line on the map throws
// those away and repaints the whole ground, so redrawing the edge 20 times a
// second while the day played held phones to about 25 frames a second. So in
// 3D the map's edge catches up twice a second, and the few meters since then
// are drawn over the map, which costs next to nothing. The printed runs and
// lifts sit on top of the map's edge, so only that short stretch covers them.
// The TV draws all of its edge over the map (its show plays for hours).

let overlay: SVGSVGElement | null = null;
let overlayOn = false;
let overlayData: GeoJSON.Feature[] = [];

function drawOverlay() {
  if (!overlay) return;
  const z = map.getZoom();
  // The band's width at this zoom, as the map draws it (see band()), so it joins the drawn pieces.
  const at = (ws: number[]) => {
    let w = ws[0];
    for (let k = 1; k < ZOOMS.length; k++) {
      if (z >= ZOOMS[k]) w = ws[k];
      else { if (z > ZOOMS[k - 1]) w = ws[k - 1] + ((z - ZOOMS[k - 1]) / (ZOOMS[k] - ZOOMS[k - 1])) * (ws[k] - ws[k - 1]); break; }
    }
    return w.toFixed(1);
  };
  const strongW = at(BAND), thinW = at(THIN);
  const sel = state.selected, me = state.me?.rider.id;
  // Flat, a line is as wide on screen as styled. In 3D the map paints it
  // onto the ground, so it narrows with distance and where it runs across the
  // view. Each stretch gets the width the painted one would have there: as
  // wide on the ground as the style says at this zoom, seen from the camera.
  const tilted = !!map.getTerrain();
  const worldPx = 512 * 2 ** z;
  const M_PER_DEG = 111_320;
  let html = '';
  for (const f of overlayData) {
    const g = f.geometry as GeoJSON.LineString;
    const rider = f.properties?.rider as string | undefined;
    // Someone picked: everyone else's line thin and faded, as on the map.
    const strong = !sel || rider === sel;
    const w = Number(strong ? strongW : thinW);
    const color = f.properties?.color ?? '#888';
    const pts = g.coordinates.map((c) => map.project(c as [number, number]));
    const open = `<g${strong ? '' : ` opacity="${rider === me ? FADED_MINE : FADED}"`} stroke="${color}">`;
    if (!tilted) {
      const d = pts.map((p, k) => `${k ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join('');
      html += `${open}<path d="${d}" stroke-width="${w.toFixed(1)}" /></g>`;
      continue;
    }
    html += open;
    for (let k = 1; k < pts.length; k++) {
      const [lon0, lat0] = g.coordinates[k - 1], [lon1, lat1] = g.coordinates[k];
      const cos = Math.cos((lat0 * Math.PI) / 180);
      const ex = (lon1 - lon0) * M_PER_DEG * cos, ny = (lat1 - lat0) * M_PER_DEG;
      const len = Math.hypot(ex, ny);
      let sw = w;
      if (len > 0.01) {
        // Half the width on the ground (m), across the stretch, and how long that looks on screen.
        const half = w / 2 / (worldPx / (40_075_016.686 * cos));
        const mx = (lon0 + lon1) / 2, my = (lat0 + lat1) / 2;
        const a = map.project([mx, my]);
        const b = map.project([mx + (-ny / len) * half / (M_PER_DEG * cos), my + (ex / len) * half / M_PER_DEG]);
        sw = Math.min(w * 2, Math.max(0.5, 2 * Math.hypot(b.x - a.x, b.y - a.y)));
      }
      const p = pts[k - 1], q = pts[k];
      html += `<path d="M${p.x.toFixed(1)},${p.y.toFixed(1)}L${q.x.toFixed(1)},${q.y.toFixed(1)}" stroke-width="${sw.toFixed(1)}" />`;
    }
    html += '</g>';
  }
  overlay.innerHTML = html;
}

function edgeOverlay(edge: GeoJSON.Feature[] | null) {
  if (!overlay) {
    overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    overlay.setAttribute('class', 'tracks-overlay');
    overlay.setAttribute('aria-hidden', 'true');
    const box = map.getCanvasContainer();
    box.insertBefore(overlay, map.getCanvas().nextSibling);
    map.on('move', () => { if (overlayOn) drawOverlay(); });
    map.on('sourcedata', (e) => {
      if (e.sourceId !== 'tracks-edge' || !map.isSourceLoaded('tracks-edge') || mapShownT === pendingT) return;
      mapShownT = pendingT;
      // The map caught up: the stretch over it starts there now, or goes (paused).
      if (lastMode === 'gap') edgeOverlay(gapPieces(mapShownT, gapT));
      else if (lastMode !== 'tv' && overlayOn) edgeOverlay(null);
    });
  }
  overlayOn = !!edge;
  overlayData = edge ?? [];
  drawOverlay();
}
/** The time the stretch over the map runs up to. */
let gapT = NaN;

/** Each rider's track from `from` to `to` (the stretch the map's edge doesn't have yet). */
function gapPieces(from: number, to: number): GeoJSON.Feature[] {
  const out: GeoJSON.Feature[] = [];
  if (!(from < to)) return out;
  for (const [id, tr] of state.tracks) {
    const rider = state.riders.get(id);
    if (!rider) continue;
    const t0 = Math.max(from, drawFrom(id));
    if (!(t0 < to)) continue;
    const a = trackAt(tr, t0), b = trackAt(tr, to);
    if (!a || !b) continue;
    const coords: [number, number][] = [[a.lon, a.lat]];
    const i0 = idxAt(tr.t, t0), i1 = idxAt(tr.t, to);
    let broke = false;
    for (let k = i0 + 1; k <= i1; k++) {
      if (tr.t[k] - tr.t[k - 1] > GAP_MS) { broke = true; break; }
      coords.push([tr.lon[k], tr.lat[k]]);
    }
    if (broke) continue;
    coords.push([b.lon, b.lat]);
    if (coords.length > 1) out.push({ type: 'Feature', properties: { rider: id, color: rider.color }, geometry: { type: 'LineString', coordinates: coords } });
  }
  return out;
}

/** How far before a piece's minute its first fix can be. */
const EDGE_SLACK_MS = 15_000;
let lastSel: string | null | undefined;
let lastLive: boolean | undefined;
let filterAt = 0;
let filterTimer: number | null = null;

function applyFilters(T: number) {
  map.setFilter('tracks', ['<=', ['get', 't1'], T] as FilterSpecification);
  map.setFilter('tracks-casing', ['<=', ['get', 't1'], T] as FilterSpecification);
  map.setFilter('tracks-future', ['>', ['get', 't1'], T] as FilterSpecification);
  for (const k of ['walk', 'hop']) map.setFilter(`tracks-${k}`, ['all', ['==', ['get', 'kind'], k], ['<=', ['get', 't1'], T]] as FilterSpecification);
  paintStrength(T);
  filterAt = performance.now();
}

/** People's lines sit under the printed runs (see style.ts), so a run's own
 *  color always shows. What matters right now is a thick band in the person's
 *  color with the run down its middle; the rest of the day is a thin faded
 *  line, your own a little stronger.
 *  - Live: each person's current run (their latest run and anything since).
 *  - Someone tapped: their whole day; everyone else faded.
 *  - Rewatching: the stretch at the time shown (a run, or the lift being ridden).
 *  - Whole day on: everything.
 *  A run done more than once is strong only on its latest lap, so it draws once. */
function paintStrength(T: number) {
  const live = T >= 1e15;
  const sel = state.selected;
  const rider = sel ? ['==', ['get', 'rider'], sel] : true;
  const once = ['==', ['get', 'dup'], 0];
  const strong = (whole
    ? ['all', once, rider]
    : live
      ? (sel ? ['all', rider, once] : ['all', ['==', ['get', 'recent'], 1], once])
      : ['all', rider, ['<=', ['get', 'seg0'], T], ['>', ['get', 'seg1'], T]]) as ExpressionSpecification;
  band('tracks-casing', strong, true);
  // Lifts are only drawn by this layer: the one being ridden is the strong line.
  map.setPaintProperty('tracks', 'line-opacity', ['case', strong, 0.95, 0.15] as ExpressionSpecification);
  const lift: unknown[] = ['interpolate', ['linear'], ['zoom']];
  ZOOMS.forEach((z, i) => lift.push(z, ['case', ['!=', ['get', 'kind'], 'lift'], 0, strong, LIFT_STRONG[i], LIFT_THIN[i]]));
  map.setPaintProperty('tracks', 'line-width', lift as ExpressionSpecification);
  for (const id of ['tracks-walk', 'tracks-hop']) map.setPaintProperty(id, 'line-opacity', ['case', strong, 0.85, 0.25] as ExpressionSpecification);
}

const ZOOMS = [11, 13, 15, 17];
/** The thick band at those zooms, and the thin faded line. */
const BAND = [3, 5, 10, 16];
const THIN = [1, 1.3, 2, 3];
const FADED = 0.3;
/** A lift line: the one being ridden, and the rest of the day's. */
const LIFT_STRONG = [2.5, 3.5, 5, 7];
const LIFT_THIN = [1, 1.3, 2.2, 3.2];
const FADED_MINE = 0.55;

/** Band or thin line per piece. `kinds`: lifts, walks and hops have their own layers. */
function band(layer: string, strong: ExpressionSpecification | boolean, kinds: boolean) {
  const me = state.me?.rider.id ?? '';
  const skip = kinds ? ['match', ['get', 'kind'], ['lift', 'walk', 'hop'], true, false] : false;
  const width: unknown[] = ['interpolate', ['linear'], ['zoom']];
  ZOOMS.forEach((z, i) => width.push(z, ['case', skip, 0, strong, BAND[i], THIN[i]]));
  map.setPaintProperty(layer, 'line-width', width as ExpressionSpecification);
  // Earlier laps of a run hide under the latest one rather than darkening it.
  map.setPaintProperty(layer, 'line-opacity', ['case', strong, 1,
    ['==', ['coalesce', ['get', 'dup'], 0], 1], 0,
    ['==', ['get', 'rider'], me], FADED_MINE, FADED] as ExpressionSpecification);
}

let whole = false;
const wholeListeners = new Set<() => void>();

/** Every line at full strength, or back to just the recent ones. */
export function setWholeDay(on: boolean) {
  whole = on;
  if (map?.getLayer('tracks')) paintStrength(Number.isFinite(lastT) ? lastT : 1e15);
  for (const f of wholeListeners) f();
}

export function wholeDay(): boolean {
  return whole;
}

export function onWholeDay(f: () => void): () => void {
  wholeListeners.add(f);
  return () => wholeListeners.delete(f);
}

/** Show tracks up to the map's time; the rest faint. */
export function updateTrackTime() {
  if (!map?.getLayer('tracks')) return;
  const live = isLive() && state.date === state.today;
  if (live !== lastLive) {
    lastLive = live;
    // The live tail only makes sense at the right-hand end of today.
    for (const id of ['tracks-tail', 'tracks-tail-casing']) map.setLayoutProperty(id, 'visibility', live ? 'visible' : 'none');
  }
  const T = live ? 1e15 : viewT();
  // Filters and strength move a whole minute at a time: each change makes the
  // map rebuild every track, which made the replay stutter (four times a
  // second before). The edge, redrawn every frame, covers the minute between.
  const TF = live ? T : Math.floor(T / PIECE_MS) * PIECE_MS;
  if (TF !== lastT) {
    lastT = TF;
    const since = performance.now() - filterAt;
    if (since >= 250 || live) {
      if (filterTimer !== null) { clearTimeout(filterTimer); filterTimer = null; }
      applyFilters(TF);
    } else if (filterTimer === null) {
      // Trailing update, so the final slider position always lands.
      filterTimer = window.setTimeout(() => { filterTimer = null; applyFilters(lastT); }, 250 - since);
    }
  }
  // Playing, the line to the dot is redrawn 20 times a second, not every
  // frame: each redraw goes through the map's worker, and every frame cost
  // a quarter of a phone's time. The dot covers the few pixels between.
  const now = performance.now();
  const mode: EdgeMode = live ? 'live' : state.tv ? 'tv' : state.playing && map.getTerrain() ? 'gap' : 'map';
  const every = mode === 'gap' ? EDGE_GAP_MS : EDGE_EVERY_MS;
  // Moving back (a drag while playing) catches up at once.
  const edgeWaits = T !== lastEdgeT && T > lastEdgeT && state.playing && mode === lastMode && mode !== 'live' && now - edgeAt < every;
  if (edgeWaits) edgeTimer ??= window.setTimeout(() => { edgeTimer = null; updateTrackTime(); }, every - (now - edgeAt));
  if ((T !== lastEdgeT || mode !== lastMode) && !edgeWaits) {
    lastMode = mode;
    edgeAt = now;
    if (edgeTimer !== null) { clearTimeout(edgeTimer); edgeTimer = null; }
    lastEdgeT = T;
    const edge: GeoJSON.Feature[] = [];
    if (!live) {
      // Back past the filter's minute and the piece that ends in it (pieces run a minute and a fix).
      const from = TF - PIECE_MS - EDGE_SLACK_MS;
      for (const [id, tr] of state.tracks) {
        const rider = state.riders.get(id);
        if (!rider) continue;
        const i = idxAt(tr.t, T);
        if (i < 0 || i >= tr.t.length - 1 || tr.t[i] < drawFrom(id)) continue;
        let j = i;
        while (j > 0 && tr.t[j - 1] >= from && tr.t[j] - tr.t[j - 1] <= GAP_MS) j--;
        const coords: [number, number][] = [];
        for (let k = j; k <= i; k++) coords.push([tr.lon[k], tr.lat[k]]);
        const at = trackAt(tr, T);
        if (at) coords.push([at.lon, at.lat]);
        if (coords.length > 1) edge.push({ type: 'Feature', properties: { rider: id, color: rider.color }, geometry: { type: 'LineString', coordinates: coords } });
      }
    }
    const tv = mode === 'tv';
    if (tv) edgeOverlay(edge);
    if (!tv || edgeOnMap) {
      edgeOnMap = !tv;
      if (!tv) pendingT = T;
      (map.getSource('tracks-edge') as GeoJSONSource).setData({ type: 'FeatureCollection', features: tv ? [] : edge });
    }
  }
  // Playing in 3D: the stretch from where the map's edge reaches to the dot, every frame.
  // Paused or flat it stays until the map has caught up (the sourcedata listener in edgeOverlay).
  gapT = T;
  if (mode === 'gap' || (mode === 'map' && overlayOn && mapShownT !== pendingT)) edgeOverlay(gapPieces(mapShownT, T));
  else if (mode !== 'tv' && overlayOn) edgeOverlay(null);
  // Strength by run, not by age (see paintStrength).
  if (state.selected !== lastSel) {
    lastSel = state.selected;
    const op = (on: number, off: number) => (state.selected
      ? ['case', ['==', ['get', 'rider'], state.selected], on, off]
      : on) as ExpressionSpecification;
    for (const id of ['tracks-edge', 'tracks-tail']) map.setPaintProperty(id, 'line-opacity', op(0.95, 0.25));
    const sel = (state.selected ? ['==', ['get', 'rider'], state.selected] : true) as ExpressionSpecification | boolean;
    for (const id of ['tracks-edge-casing', 'tracks-tail-casing']) band(id, sel, false);
    paintStrength(TF);
    map.setPaintProperty('tracks-future', 'line-opacity', op(0.25, 0.08));
    // Selected rider's pieces on top.
    for (const id of ['tracks', 'tracks-casing']) map.setLayoutProperty(id, 'line-sort-key', state.selected ? ['case', ['==', ['get', 'rider'], state.selected], 1, 0] : 0);
    if (overlayOn) drawOverlay();
  }
}
