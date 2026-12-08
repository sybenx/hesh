// Lift cables in 3D. A line layer is painted onto the terrain, so with 3D on a
// lift would bend over every bump and dip like a run does. Here each lift is
// strung in the air instead: straight from station to station, going over a
// tower only where the ground would otherwise rise above the line, the way a
// real cable runs, with towers standing under it every so often. The flat
// line stays underneath as a faint shadow, and the lift's name and arrows sit
// on it.
import maplibregl, { type CustomLayerInterface, type CustomRenderMethodInput, type Map as MLMap } from 'maplibre-gl';
import { heightsAt } from './snow';
import { liftStatusOf, onLiftsRedrawn } from './status';

/** How much 3D terrain is stretched upward (map.ts turns terrain on with it). */
export const TERRAIN_EXAGGERATION = 1.25;

// Display heuristics (how the map is drawn), not tracker tunables.
/** Zoom the ground under a lift is read at (or the nearest lower one the package has). */
const SAMPLE_Z = 14;
/** The ground under a lift is read about this often along it. */
const STEP_M = 12;
/** The cable's height above the ground at the stations. */
const STATION_M = 8;
/** The least the cable clears the ground between stations (a tower's height). */
const CLEAR_M = 12;
/** Towers stand where the cable bends over the ground, and at least this often in between. */
const TOWER_M = 250;
/** No two towers (or a tower and a station) closer than this. */
const TOWER_GAP_M = 120;
/** A tower's foot goes this far into the ground, so it never floats where the 3D ground sits lower. */
const FOOT_M = 10;

const LAYER_ID = 'lift-cables';
/** Lifts that run along the snow (T-bars, carpets, tows): they stay on the ground. */
const SURFACE_LIFTS = ['t-bar', 'j-bar', 'platter', 'rope_tow', 'magic_carpet', 'drag_lift'];
const IS_SURFACE = ['match', ['get', 'aerialway'], SURFACE_LIFTS, true, false];
/** How strong the flat line under a cable stays (a shadow); its white edge and chair ticks go. */
const SHADOW = { lifts: 0.22, 'lifts-closed': 0.22, 'lifts-casing': 0, 'lifts-ticks': 0 } as const;

type Pt = { x: number; y: number; z: number };
/** One lift line in the air: mercator x/y, z in meters (terrain exaggeration included). */
type Cable = { osmId: string | null; pts: Pt[]; towers: { foot: Pt; top: Pt }[] };

let cables: Cable[] = [];
let shownOn: MLMap | null = null;
let gen = 0;
let selected: string | null = null;
let geometryDirty = false;
let stateDirty = false;
/** What the last frame drew with, for taps on a cable. */
let lastFrame: { m: Float64Array; w: number; h: number; near: number } | null = null;

// --------------------------------------------------------------- the shape

const M_PER_DEG = 111_320;

function lineParts(g: GeoJSON.Geometry | null | undefined): [number, number][][] {
  if (!g) return [];
  if (g.type === 'LineString') return [g.coordinates as [number, number][]];
  if (g.type === 'MultiLineString') return g.coordinates as [number, number][][];
  return [];
}

type Sample = { lon: number; lat: number; d: number; corner: boolean };

/** Points along a line about STEP_M apart, keeping its own corners, with the distance to each. */
function densify(line: [number, number][]): Sample[] {
  const out: Sample[] = [{ lon: line[0][0], lat: line[0][1], d: 0, corner: true }];
  let d = 0;
  for (let i = 1; i < line.length; i++) {
    const [ax, ay] = line[i - 1], [bx, by] = line[i];
    const k = Math.cos((ay * Math.PI) / 180);
    const len = Math.hypot((bx - ax) * M_PER_DEG * k, (by - ay) * M_PER_DEG);
    const n = Math.max(1, Math.ceil(len / STEP_M));
    for (let j = 1; j <= n; j++) {
      const t = j / n;
      out.push({ lon: ax + (bx - ax) * t, lat: ay + (by - ay) * t, d: d + len * t, corner: j === n });
    }
    d += len;
  }
  return out;
}

/**
 * The cable over one line: the lowest run of straight spans that clears the
 * ground everywhere (the upper hull of the ground plus clearance), with the
 * line's own corners kept so it still turns where the lift turns.
 */
function stringCable(s: Sample[], ground: Float32Array, at: number): Omit<Cable, 'osmId'> | null {
  const n = s.length;
  const top: number[] = [];
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const h = ground[at + i];
    const end = i === 0 || i === n - 1;
    if (!Number.isFinite(h)) { if (end) return null; z[i] = NaN; continue; }
    z[i] = h * TERRAIN_EXAGGERATION + (end ? STATION_M : CLEAR_M);
  }
  // Upper hull, left to right along the line.
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(z[i])) continue;
    while (top.length >= 2) {
      const o = top[top.length - 2], a = top[top.length - 1];
      const cross = (s[a].d - s[o].d) * (z[i] - z[o]) - (z[a] - z[o]) * (s[i].d - s[o].d);
      if (cross >= 0) top.pop(); else break;
    }
    top.push(i);
  }
  const onTop = new Set(top);
  /** The cable's height over sample i. */
  let k = 0;
  const cableZ = (i: number) => {
    if (onTop.has(i)) return z[i];
    while (k < top.length - 2 && top[k + 1] < i) k++;
    const a = top[k], b = top[Math.min(k + 1, top.length - 1)];
    const t = b === a ? 0 : (s[i].d - s[a].d) / (s[b].d - s[a].d);
    return z[a] + (z[b] - z[a]) * t;
  };
  const merc = (i: number) => maplibregl.MercatorCoordinate.fromLngLat([s[i].lon, s[i].lat]);
  const pts: Pt[] = [];
  for (let i = 0; i < n; i++) {
    if (!onTop.has(i) && !s[i].corner) continue;
    const m = merc(i);
    pts.push({ x: m.x, y: m.y, z: cableZ(i) });
  }
  if (pts.length < 2) return null;

  // Towers: where the cable rests on the ground's hull, then more along long
  // straight spans so none runs farther than TOWER_M unheld.
  const end = s[n - 1].d;
  const held: number[] = [0];
  for (const i of top) {
    if (s[i].d - s[held[held.length - 1]].d >= TOWER_GAP_M && end - s[i].d >= TOWER_GAP_M) held.push(i);
  }
  held.push(n - 1);
  const stand: number[] = [];
  for (let j = 1; j < held.length; j++) {
    const a = held[j - 1], b = held[j];
    const span = s[b].d - s[a].d;
    const more = Math.ceil(span / TOWER_M) - 1;
    let i = a;
    for (let q = 1; q <= more; q++) {
      const want = s[a].d + (span * q) / (more + 1);
      while (i < b && s[i + 1].d <= want) i++;
      const pick = i + 1 <= b && s[i + 1].d - want < want - s[i].d ? i + 1 : i;
      if (pick > a && pick < b) stand.push(pick);
    }
    if (b !== n - 1) stand.push(b);
  }
  k = 0;
  const towers: Cable['towers'] = [];
  for (const i of stand.sort((a, b) => a - b)) {
    const h = ground[at + i];
    if (!Number.isFinite(h)) continue;
    const m = merc(i);
    towers.push({ foot: { x: m.x, y: m.y, z: h * TERRAIN_EXAGGERATION - FOOT_M }, top: { x: m.x, y: m.y, z: cableZ(i) } });
  }
  return { pts, towers };
}

async function buildCables(lifts: GeoJSON.Feature[]): Promise<Cable[]> {
  const lines: { osmId: string | null; s: Sample[] }[] = [];
  for (const f of lifts) {
    const osmId = f.properties?.osm_id != null ? String(f.properties.osm_id) : null;
    if (SURFACE_LIFTS.includes(String(f.properties?.aerialway ?? ''))) continue;
    for (const l of lineParts(f.geometry)) if (l.length > 1) lines.push({ osmId, s: densify(l) });
  }
  if (!lines.length) return [];
  const pts: [number, number][] = [];
  for (const l of lines) for (const p of l.s) pts.push([p.lon, p.lat]);
  const ground = await heightsAt(pts, SAMPLE_Z);
  const out: Cable[] = [];
  let at = 0;
  for (const l of lines) {
    const c = stringCable(l.s, ground, at);
    at += l.s.length;
    if (c) out.push({ osmId: l.osmId, ...c });
  }
  return out;
}

// --------------------------------------------------------------- the layer

const VERT = `
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_half;
uniform float u_near;
uniform vec2 u_width;
uniform vec4 u_color;
uniform vec4 u_color_closed;
uniform float u_selected_only;
uniform float u_tower;
attribute vec3 a_start;
attribute vec3 a_end;
attribute vec2 a_corner;
attribute vec3 a_state;
varying vec4 v_color;
void main() {
  vec4 s = u_matrix * vec4(a_start, 1.0);
  vec4 e = u_matrix * vec4(a_end, 1.0);
  // A span reaching behind the camera is cut at the near plane.
  if (s.w < u_near) s = mix(s, e, (u_near - s.w) / (e.w - s.w));
  if (e.w < u_near) e = mix(e, s, (u_near - e.w) / (s.w - e.w));
  vec2 ss = s.xy / s.w * u_half;
  vec2 es = e.xy / e.w * u_half;
  vec2 dir = es - ss;
  float len = length(dir);
  dir = len > 1e-6 ? dir / len : vec2(1.0, 0.0);
  vec2 across = vec2(-dir.y, dir.x);
  // a_state: closed, selected, tower.
  float w = mix(u_width.x, u_width.y, a_state.x) * mix(1.0, u_tower, a_state.z);
  if (u_selected_only > 0.5) w *= a_state.y * (1.0 - a_state.z);
  vec4 p = a_corner.x < 0.5 ? s : e;
  // Square ends, so spans meet without a gap where the cable bends.
  vec2 off = (across * a_corner.y + dir * (a_corner.x * 2.0 - 1.0)) * w * 0.5;
  p.xy += off / u_half * p.w;
  gl_Position = (s.w < u_near && e.w < u_near) ? vec4(2.0, 2.0, 2.0, 1.0) : p;
  vec4 c = mix(u_color, u_color_closed, a_state.x);
  v_color = vec4(c.rgb * c.a, c.a);
}`;

const FRAG = `
precision mediump float;
varying vec4 v_color;
void main() { gl_FragColor = v_color; }`;

type GL = WebGLRenderingContext | WebGL2RenderingContext;

function compile(gl: GL): WebGLProgram {
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('lift cables: ' + gl.getShaderInfoLog(s));
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('lift cables: ' + gl.getProgramInfoLog(p));
  return p;
}

const rgba = (hex: string, a: number): [number, number, number, number] =>
  [parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255, a];

/** A line width in CSS px at this zoom, between the stops given ([zoom, px], ...). */
function byZoom(z: number, ...stops: [number, number][]): number {
  if (z <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    const [z1, w1] = stops[i];
    if (z <= z1) {
      const [z0, w0] = stops[i - 1];
      return w0 + ((w1 - w0) * (z - z0)) / (z1 - z0);
    }
  }
  return stops[stops.length - 1][1];
}

/** a x b, 4x4 column-major, in doubles. */
function mul(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let v = 0;
    for (let k = 0; k < 4; k++) v += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = v;
  }
  return o;
}

// Same looks as the flat lift layers in style.ts.
const LIFT = rgba('#363c47', 1);
const LIFT_CLOSED = rgba('#8a929e', 0.8);

function cableLayer(): CustomLayerInterface {
  let gl: GL | null = null;
  let prog: WebGLProgram | null = null;
  let geo: WebGLBuffer | null = null;
  let stateBuf: WebGLBuffer | null = null;
  let idx: WebGLBuffer | null = null;
  let count = 0;
  let origin = { x: 0, y: 0 };
  let loc: Record<string, number> = {};
  let uni: Record<string, WebGLUniformLocation | null> = {};

  function upload() {
    if (!gl) return;
    const quads = cables.reduce((n, c) => n + c.pts.length - 1 + c.towers.length, 0);
    origin = cables.length ? { x: cables[0].pts[0].x, y: cables[0].pts[0].y } : { x: 0, y: 0 };
    // Per corner: start xyz, end xyz, (end?, side).
    const v = new Float32Array(quads * 4 * 8);
    const ix = new Uint32Array(quads * 6);
    let q = 0;
    const quad = (a: Pt, b: Pt) => {
      const corners = [[0, -1], [0, 1], [1, -1], [1, 1]];
      corners.forEach(([t, side], j) => {
        v.set([a.x - origin.x, a.y - origin.y, a.z, b.x - origin.x, b.y - origin.y, b.z, t, side], (q * 4 + j) * 8);
      });
      ix.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4 + 1, q * 4 + 3, q * 4 + 2], q * 6);
      q++;
    };
    // Each cable's spans, then its towers (uploadState walks them in the same order).
    for (const c of cables) {
      for (let i = 1; i < c.pts.length; i++) quad(c.pts[i - 1], c.pts[i]);
      for (const t of c.towers) quad(t.foot, t.top);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, geo);
    gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idx);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STATIC_DRAW);
    count = quads * 6;
    geometryDirty = false;
    stateDirty = true;
  }

  /** Closed and selected, per corner (status and taps change these, not the shape). */
  function uploadState() {
    if (!gl) return;
    const quads = count / 6;
    const s = new Float32Array(quads * 4 * 3);
    let q = 0;
    for (const c of cables) {
      const closed = liftStatusOf(c.osmId) === 'closed' ? 1 : 0;
      const sel = selected != null && c.osmId === selected ? 1 : 0;
      const n = c.pts.length - 1;
      for (let i = 0; i < n + c.towers.length; i++, q++) for (let j = 0; j < 4; j++) s.set([closed, sel, i < n ? 0 : 1], (q * 4 + j) * 3);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, stateBuf);
    gl.bufferData(gl.ARRAY_BUFFER, s, gl.DYNAMIC_DRAW);
    stateDirty = false;
  }

  return {
    id: LAYER_ID,
    type: 'custom',
    renderingMode: '3d',
    onAdd(_map, g) {
      gl = g;
      prog = compile(g);
      geo = g.createBuffer();
      stateBuf = g.createBuffer();
      idx = g.createBuffer();
      for (const a of ['a_start', 'a_end', 'a_corner', 'a_state']) loc[a] = g.getAttribLocation(prog, a);
      for (const u of ['u_matrix', 'u_half', 'u_near', 'u_width', 'u_color', 'u_color_closed', 'u_selected_only', 'u_tower']) uni[u] = g.getUniformLocation(prog, u);
      geometryDirty = true;
    },
    onRemove(_map, g) {
      for (const b of [geo, stateBuf, idx]) if (b) g.deleteBuffer(b);
      if (prog) g.deleteProgram(prog);
      gl = prog = geo = stateBuf = idx = null;
      loc = {};
      uni = {};
      lastFrame = null;
    },
    render(g, args: CustomRenderMethodInput) {
      const m = shownOn;
      if (!m || !m.getTerrain() || !prog || !cables.length) { lastFrame = null; return; }
      if (geometryDirty) upload();
      if (stateDirty) uploadState();
      if (!count) return;
      // World pixels and meters (what the map's own matrix takes) from
      // mercator offsets around the cables' origin, kept in doubles so
      // nothing shakes when zoomed right in.
      const zoom = m.getZoom();
      const ws = 512 * Math.pow(2, zoom);
      const local = new Float64Array([ws, 0, 0, 0, 0, ws, 0, 0, 0, 0, 1, 0, origin.x * ws, origin.y * ws, 0, 1]);
      const mat = mul(args.modelViewProjectionMatrix, local);
      const canvas = m.getCanvas();
      const dpr = g.drawingBufferWidth / Math.max(1, canvas.clientWidth);
      lastFrame = { m: mat, w: canvas.clientWidth, h: canvas.clientHeight, near: args.nearZ };

      g.useProgram(prog);
      g.uniformMatrix4fv(uni.u_matrix, false, new Float32Array(mat));
      g.uniform2f(uni.u_half, g.drawingBufferWidth / 2, g.drawingBufferHeight / 2);
      g.uniform1f(uni.u_near, args.nearZ);
      g.bindBuffer(g.ARRAY_BUFFER, geo);
      const F = 4;
      g.enableVertexAttribArray(loc.a_start);
      g.vertexAttribPointer(loc.a_start, 3, g.FLOAT, false, 8 * F, 0);
      g.enableVertexAttribArray(loc.a_end);
      g.vertexAttribPointer(loc.a_end, 3, g.FLOAT, false, 8 * F, 3 * F);
      g.enableVertexAttribArray(loc.a_corner);
      g.vertexAttribPointer(loc.a_corner, 2, g.FLOAT, false, 8 * F, 6 * F);
      g.bindBuffer(g.ARRAY_BUFFER, stateBuf);
      g.enableVertexAttribArray(loc.a_state);
      g.vertexAttribPointer(loc.a_state, 3, g.FLOAT, false, 3 * F, 0);
      // Towers come in as the map closes in (they'd only clutter a whole-resort view).
      g.uniform1f(uni.u_tower, byZoom(zoom, [13.5, 0], [15, 0.8]));
      g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, idx);
      // Hidden behind the mountain where it goes behind it, but never
      // hiding its own white edge from itself.
      g.depthMask(false);
      const ui32 = g instanceof WebGL2RenderingContext || !!g.getExtension('OES_element_index_uint');
      const draw = (wOpen: number, wClosed: number, c: number[], cClosed: number[], selOnly: boolean) => {
        g.uniform2f(uni.u_width, wOpen * dpr, wClosed * dpr);
        g.uniform4fv(uni.u_color, c);
        g.uniform4fv(uni.u_color_closed, cClosed);
        g.uniform1f(uni.u_selected_only, selOnly ? 1 : 0);
        // Each pixel once per pass, so see-through parts don't darken where spans overlap.
        g.clear(g.STENCIL_BUFFER_BIT);
        if (ui32) g.drawElements(g.TRIANGLES, count, g.UNSIGNED_INT, 0);
      };
      g.enable(g.STENCIL_TEST);
      g.stencilMask(0xff);
      g.clearStencil(0);
      g.stencilFunc(g.EQUAL, 0, 0xff);
      g.stencilOp(g.KEEP, g.KEEP, g.INCR);
      // A tapped lift: the same soft band the flat map puts under it.
      if (selected != null) {
        const band = byZoom(zoom, [11, 7], [15, 14], [17, 22]);
        draw(band, band, rgba('#1b1f26', 0.16), rgba('#1b1f26', 0.16), true);
      }
      const casing = byZoom(zoom, [11, 3], [15, 5]);
      draw(casing, casing, rgba('#ffffff', 0.85), rgba('#ffffff', 0.4), false);
      draw(byZoom(zoom, [11, 1.2], [15, 2]), byZoom(zoom, [11, 0.8], [15, 1.4]), LIFT, LIFT_CLOSED, false);
      g.disable(g.STENCIL_TEST);
      for (const a of ['a_start', 'a_end', 'a_corner', 'a_state']) g.disableVertexAttribArray(loc[a]);
    },
  };
}

// --------------------------------------------------------------- the map side

/** Each flat lift layer's own opacity, from style.ts (kept the first time it is changed). */
const styled = new Map<string, unknown>();
let shadowOn = false;

/** The flat lifts: a faint shadow under the cables while they show, else as styled. */
function syncShadow(map: MLMap) {
  const on = !!map.getTerrain() && cables.length > 0 && !!map.getLayer(LAYER_ID);
  // Only when it changes: a data-driven paint change re-parses the lifts.
  if (on === shadowOn) return;
  shadowOn = on;
  for (const [id, faint] of Object.entries(SHADOW)) {
    if (!map.getLayer(id)) continue;
    if (!styled.has(id)) styled.set(id, map.getPaintProperty(id, 'line-opacity') ?? 1);
    const full = styled.get(id);
    map.setPaintProperty(id, 'line-opacity', (on ? ['case', IS_SURFACE, full, faint] : full) as never);
  }
}

let listening: MLMap | null = null;

/** String the shown resort's lifts in the air for 3D (needs the package's elevation tiles). */
export async function showCables(map: MLMap, lifts: GeoJSON.Feature[]) {
  clearCables(map);
  const mine = ++gen;
  if (listening !== map) {
    listening = map;
    map.on('terrain', () => syncShadow(map));
    onLiftsRedrawn(() => { stateDirty = true; map.triggerRepaint(); });
  }
  let built: Cable[];
  try { built = await buildCables(lifts); } catch (e) { console.warn('lift cables', e); return; }
  if (mine !== gen || !built.length) return;
  cables = built;
  shownOn = map;
  geometryDirty = true;
  if (!map.getLayer(LAYER_ID)) map.addLayer(cableLayer(), map.getLayer('stations') ? 'stations' : undefined);
  syncShadow(map);
  map.triggerRepaint();
}

/** Take the cables off (another resort, or none). */
export function clearCables(map: MLMap) {
  gen++;
  cables = [];
  shownOn = null;
  selected = null;
  lastFrame = null;
  if (map.getLayer(LAYER_ID)) map.removeLayer(LAYER_ID);
  syncShadow(map);
}

/** The cables are drawn (3D on and the lifts strung). */
export function cablesShown(): boolean {
  return !!shownOn?.getTerrain() && cables.length > 0 && lastFrame != null;
}

/** Farther than this from its lift's line, a rider is left where they are (a wrong match). */
const ON_CABLE_M = 100;

/**
 * Where someone riding this lift is on its cable: the nearest point of the
 * line to them, and the cable's height there (map elevation units, terrain
 * exaggeration included). Null without drawn cables, for a lift that runs on
 * the snow, or when they are far from it.
 */
export function onCable(osmId: string | null | undefined, lon: number, lat: number): { lngLat: [number, number]; z: number } | null {
  if (!osmId || !cablesShown()) return null;
  const p = maplibregl.MercatorCoordinate.fromLngLat([lon, lat]);
  let best: { x: number; y: number; z: number; d2: number } | null = null;
  for (const c of cables) {
    if (c.osmId !== osmId) continue;
    for (let i = 1; i < c.pts.length; i++) {
      const a = c.pts[i - 1], b = c.pts[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
      const x = a.x + dx * t, y = a.y + dy * t;
      const d2 = (p.x - x) ** 2 + (p.y - y) ** 2;
      if (!best || d2 < best.d2) best = { x, y, z: a.z + (b.z - a.z) * t, d2 };
    }
  }
  if (!best || Math.sqrt(best.d2) > ON_CABLE_M * p.meterInMercatorCoordinateUnits()) return null;
  const ll = new maplibregl.MercatorCoordinate(best.x, best.y).toLngLat();
  return { lngLat: [ll.lng, ll.lat], z: best.z };
}

/** Mark a lift's cable as tapped (or none). */
export function selectCable(osmId: string | null) {
  if (selected === osmId) return;
  selected = osmId;
  stateDirty = true;
  shownOn?.triggerRepaint();
}

/** The lift whose cable is drawn under a tap (CSS px), if any. */
export function cableAt(point: { x: number; y: number }, px = 12): string | null {
  const f = lastFrame;
  if (!f || !cablesShown()) return null;
  const project = (p: Pt): [number, number] | null => {
    const x = p.x - cables[0].pts[0].x, y = p.y - cables[0].pts[0].y;
    const m = f.m;
    const cx = m[0] * x + m[4] * y + m[8] * p.z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * p.z + m[13];
    const cw = m[3] * x + m[7] * y + m[11] * p.z + m[15];
    if (cw < f.near) return null;
    return [((cx / cw + 1) / 2) * f.w, ((1 - cy / cw) / 2) * f.h];
  };
  let best: { id: string; d: number } | null = null;
  for (const c of cables) {
    if (c.osmId == null) continue;
    let prev = project(c.pts[0]);
    for (let i = 1; i < c.pts.length; i++) {
      const cur = project(c.pts[i]);
      if (prev && cur) {
        const d = distToSegment(point.x, point.y, prev, cur);
        if (d <= px && (!best || d < best.d)) best = { id: c.osmId, d };
      }
      prev = cur;
    }
  }
  return best?.id ?? null;
}

function distToSegment(x: number, y: number, a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len2)) : 0;
  return Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy));
}
