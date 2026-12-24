// All the group's mountains on one map, zoomed far out: what Hesh opens on
// when nobody is skiing. Each one is drawn from its own package (outline, runs,
// lifts, heights). Two sizes, switched in the map menu: big (a cutout easy to
// know and tap, which meets its real size as the map zooms in) or real size.
// Tapping one flies in, then the resort's own map (map.ts) takes over at the
// same spot. Drawn on a canvas over that map, so the two never mix.
import type { ResortPackage } from '../api';
import { absUrl, api } from '../api';
import { PMTiles } from 'pmtiles';
import { areaResort } from '../area';
import reliefUrl from '../generated/relief.webp?url';
import roadsUrl from '../generated/roads.json?url';
import { avatarOf, state } from '../store';
import { viewerPosition } from './follow';
import { appPlace } from '../nativeApp';
import { map, resortBounds, revealFrom, uiPadding } from './map';

type P = [number, number];
type Box = [number, number, number, number];
interface Shade { box: Box; im: CanvasImageSource }
interface Area {
  id: string; version: string; name: string; box: Box; mid: P;
  shape: Path2D; all: Path2D; runs: [string, Path2D][]; lifts: Path2D;
  shade: Shade | null;
}

/** Paths are kept in units of this much of the world around a middle point: small numbers stay exact. */
const UNIT = 1e5;
/** Big: how wide a mountain is drawn at least (px), and the least when others are close by. */
const BIG_PX = 112;
const BIG_MIN_PX = 44;
/** The whole view never starts closer than this (map zoom). */
const HOME_MAX_ZOOM = 8;
/** Big mountains grow this gently at first as the map zooms in (0: not at all, 1: as fast as the map). */
const GROW = 0.25;
/** The resort's map pinched out until the mountain is this much of the screen's width opens all the mountains. */
const OUT_SHARE = 0.6;
const FLY_MS = 1300;
/** The resort's map gets at most this long to load before it shows anyway. */
const WAIT_MS = 8000;

/** What relief.webp covers (pipeline/relief.py prints it). */
const RELIEF_BOX: Box = [0.171875, 0.34375, 0.21875, 0.40625];
const RUN_COLOR: Record<string, string> = { novice: '#1f9d55', easy: '#1f9d55', intermediate: '#2368e1', advanced: '#1b1f26', expert: '#1b1f26', freeride: '#e07b00', extreme: '#d93025' };
/** Straight state borders around Utah and Colorado. */
const BORDERS: P[][] = [[[-109.05, 37], [-109.05, 41]], [[-114.04, 37], [-114.04, 42]], [[-114.04, 42], [-111.05, 42], [-111.05, 41], [-102.05, 41]], [[-111.05, 42], [-111.05, 44.5]], [[-111.05, 45], [-104.05, 45], [-104.05, 41]], [[-114.05, 37], [-102.04, 37], [-102.04, 41]], [[-109.05, 37], [-109.05, 33]]];

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const ease = (v: number, a: number, b: number) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const world = (lon: number, lat: number): P => [(lon + 180) / 360, (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2];
const lonLat = (x: number, y: number): P => [x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI];

// ---------------------------------------------------------------- what is drawn

let areas: Area[] = [];
let land: HTMLImageElement | null = null;
let roads: { mid: P; big: Path2D; small: Path2D; borders: Path2D; cities: [string, P][] } | null = null;
let you: P | null = null;

const linesOf = (g: GeoJSON.Geometry): P[][] =>
  g.type === 'LineString' ? [g.coordinates as P[]] : g.type === 'MultiLineString' || g.type === 'Polygon' ? (g.coordinates as P[][]) : g.type === 'MultiPolygon' ? (g.coordinates as P[][][]).flat() : [];

function trace(path: Path2D, line: P[], mid: P, close = false) {
  line.forEach((c, i) => {
    const w = world(c[0], c[1]);
    const x = (w[0] - mid[0]) * UNIT, y = (w[1] - mid[1]) * UNIT;
    if (i) path.lineTo(x, y); else path.moveTo(x, y);
  });
  if (close) path.closePath();
}

async function geo(url: string): Promise<GeoJSON.Feature[]> {
  const res = await fetch(absUrl(url));
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`mountain file ${res.status}`);
  const g = await res.json();
  return g.type === 'FeatureCollection' ? g.features : g.type === 'Feature' ? [g] : [{ type: 'Feature', properties: {}, geometry: g }];
}

/** The mountain's own shaded ground, from the heights in its package. */
async function shadeOf(pkg: ResortPackage, box: Box): Promise<Shade | null> {
  const dem = pkg.files.terrain;
  if (!dem) return null;
  const pm = new PMTiles(absUrl(dem.url));
  const head = await pm.getHeader();
  let z = head.maxZoom, x0 = 0, x1 = 0, y0 = 0, y1 = 0;
  for (; z >= head.minZoom; z--) {
    const k = 2 ** z;
    x0 = Math.floor(box[0] * k); x1 = Math.floor(box[2] * k); y0 = Math.floor(box[1] * k); y1 = Math.floor(box[3] * k);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= 6) break;
  }
  if (z < head.minZoom) return null;
  const tiles: { x: number; y: number; im: ImageBitmap }[] = [];
  await Promise.all(Array.from({ length: (x1 - x0 + 1) * (y1 - y0 + 1) }, async (_, i) => {
    const x = x0 + (i % (x1 - x0 + 1)), y = y0 + Math.floor(i / (x1 - x0 + 1));
    const t = await pm.getZxy(z, x, y);
    if (t) tiles.push({ x, y, im: await createImageBitmap(new Blob([t.data]), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }) });
  }));
  if (!tiles.length) return null;
  const size = tiles[0].im.width, w = (x1 - x0 + 1) * size, h = (y1 - y0 + 1) * size;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const g = cv.getContext('2d', { willReadFrequently: true })!;
  for (const t of tiles) { g.drawImage(t.im, (t.x - x0) * size, (t.y - y0) * size); t.im.close(); }
  const px = g.getImageData(0, 0, w, h), d = px.data;
  const el = new Float32Array(w * h);
  const terrarium = String(dem.encoding) === 'terrarium';
  for (let i = 0, j = 0; i < el.length; i++, j += 4) {
    el[i] = !d[j + 3] ? NaN : terrarium ? d[j] * 256 + d[j + 1] + d[j + 2] / 256 - 32768 : (d[j] * 65536 + d[j + 1] * 256 + d[j + 2]) * 0.1 - 10000;
  }
  const lat = lonLat(0, (box[1] + box[3]) / 2)[1];
  const m = (40075016 * Math.cos((lat * Math.PI) / 180)) / (size * 2 ** z);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, j = i * 4;
    const gx = ((el[y * w + Math.min(w - 1, x + 1)] - el[y * w + Math.max(0, x - 1)]) / (2 * m)) * 1.5;
    const gy = ((el[Math.min(h - 1, y + 1) * w + x] - el[Math.max(0, y - 1) * w + x]) / (2 * m)) * 1.5;
    const s = (gx * 0.55 + gy * 0.6 + 0.58) / Math.sqrt(gx * gx + gy * gy + 1);
    if (!Number.isFinite(s)) { d[j + 3] = 0; continue; }
    const dark = clamp((0.58 - s) * 1.15, 0, 1), light = clamp((s - 0.58) * 1.6, 0, 1);
    const mix = (base: number, low: number) => { const c = base * (1 - dark) + low * dark; return c + (255 - c) * light; };
    d[j] = mix(243, 96); d[j + 1] = mix(246, 122); d[j + 2] = mix(250, 164); d[j + 3] = 255;
  }
  g.putImageData(px, 0, 0);
  // Its edges fade into the wide picture around it.
  g.globalCompositeOperation = 'destination-in';
  for (const [ex, ey] of [[w, 0], [0, h]]) {
    const f = g.createLinearGradient(0, 0, ex, ey);
    f.addColorStop(0, '#0000'); f.addColorStop(0.15, '#000'); f.addColorStop(0.85, '#000'); f.addColorStop(1, '#0000');
    g.fillStyle = f; g.fillRect(0, 0, w, h);
  }
  const k = 2 ** z;
  return { box: [x0 / k, y0 / k, (x1 + 1) / k, (y1 + 1) / k], im: cv };
}

async function loadArea(id: string): Promise<Area> {
  const pkg = await api.pkg(id);
  const [edge, runs, lifts] = await Promise.all([geo(pkg.files.boundary.url), geo(pkg.files.runs.url), geo(pkg.files.lifts.url)]);
  const a = world(pkg.bbox[0], pkg.bbox[3]), b = world(pkg.bbox[2], pkg.bbox[1]);
  const mid: P = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const area: Area = { id, version: pkg.resort.package_version, name: pkg.resort.name, box: [a[0], a[1], b[0], b[1]], mid, shape: new Path2D(), all: new Path2D(), runs: [], lifts: new Path2D(), shade: null };
  for (const f of edge) for (const l of linesOf(f.geometry)) trace(area.shape, l, mid, true);
  const by = new Map<string, Path2D>();
  for (const f of runs) {
    if (f.geometry?.type !== 'LineString' && f.geometry?.type !== 'MultiLineString') continue;
    const color = RUN_COLOR[String(f.properties?.difficulty ?? '')] ?? '#8a929e';
    if (!by.has(color)) by.set(color, new Path2D());
    for (const l of linesOf(f.geometry)) { trace(by.get(color)!, l, mid); trace(area.all, l, mid); }
  }
  area.runs = [...by];
  for (const f of lifts) if (f.geometry) for (const l of linesOf(f.geometry)) trace(area.lifts, l, mid);
  // Decoration: without it the mountain is plain white.
  const px = (b[0] - a[0]) * 0.5, py = (b[1] - a[1]) * 0.5;
  void shadeOf(pkg, [a[0] - px, a[1] - py, b[0] + px, b[1] + py]).then((s) => { area.shade = s; draw(); }).catch((e) => console.warn('mountain shading', e));
  return area;
}

let loading = '';
async function loadAreas() {
  const list = state.resorts.filter((r) => !r.hidden);
  const key = list.map((r) => `${r.id}:${r.package_version}`).join();
  if (!key || key === loading) return;
  loading = key;
  const got = await Promise.all(list.map((r) => areas.find((a) => a.id === r.id && a.version === r.package_version)
    ?? loadArea(r.id).catch((e) => { console.warn('mountain', e); return null; })));
  if (loading !== key) return;
  areas = got.filter((a): a is Area => !!a);
  // One didn't load (no signal): again in a while.
  if (areas.length < list.length) setTimeout(() => { if (loading === key) { loading = ''; if (state.mountains) void loadAreas(); } }, 10_000);
  names();
  if (!touched && !flight && shown && !leaving) cam = home();
  draw();
}

let backdropAsked = false;
async function loadBackdrop() {
  if (backdropAsked) return;
  backdropAsked = true;
  const im = new Image();
  im.onload = () => { land = im; draw(); };
  im.src = reliefUrl;
  try {
    const fc = (await (await fetch(roadsUrl)).json()) as GeoJSON.FeatureCollection;
    const r = { mid: world(-108.5, 39.5), big: new Path2D(), small: new Path2D(), borders: new Path2D(), cities: [] as [string, P][] };
    const cities: [string, P, number][] = [];
    for (const f of fc.features) {
      const c = f.properties?.class;
      if (f.geometry.type === 'Point') { if (c === 'city') cities.push([String(f.properties!.name), world(...(f.geometry.coordinates as P)), Number(f.properties!.pop) || 0]); }
      else if (c === 'motorway' || c === 'trunk') for (const l of linesOf(f.geometry)) trace(c === 'motorway' ? r.big : r.small, l, r.mid);
    }
    for (const l of BORDERS) trace(r.borders, l, r.mid);
    r.cities = cities.sort((a, b) => b[2] - a[2]).map(([n, p]) => [n, p]);
    roads = r;
    draw();
  } catch (e) { console.warn('roads', e); backdropAsked = false; }
}

// ---------------------------------------------------------------- the camera

/** Middle of the screen (world, 0 to 1) and px per world. */
interface Cam { x: number; y: number; s: number }
let cv: HTMLCanvasElement | null = null;
let list: HTMLElement | null = null;
let cam: Cam = { x: 0.2, y: 0.38, s: 20_000 };
let shown = false;
let leaving = 0;
let touched = false;
let flight = 0;
/** Where the flight under way is going. */
let flightTo: Cam | null = null;
let onPick: (id: string) => void = () => {};

const W = () => cv!.clientWidth, H = () => cv!.clientHeight;

/** Center the camera on a box, clear of the floating UI. */
function framed(b: Box, extra: number, maxS = Infinity): Cam {
  const p = uiPadding();
  const w = Math.max(60, W() - p.left - p.right - extra * 2), h = Math.max(60, H() - p.top - p.bottom - extra * 2);
  const s = Math.min(maxS, w / Math.max(b[2] - b[0], 1e-9), h / Math.max(b[3] - b[1], 1e-9));
  return { s, x: (b[0] + b[2]) / 2 - (p.left - p.right) / 2 / s, y: (b[1] + b[3]) / 2 - (p.top - p.bottom) / 2 / s };
}

function home(): Cam {
  // Not on you alone: with no mountain in it yet, the view would zoom right in on you.
  if (!areas.length) return cam;
  const pts = areas.map((a) => a.mid);
  if (you) pts.push(you);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const c = framed([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], state.bigMountains ? 74 : 50, 512 * 2 ** HOME_MAX_ZOOM);
  homeS = c.s;
  return c;
}

function fly(to: Cam, done?: () => void) {
  cancelAnimationFrame(flight);
  flightTo = to;
  const from = { ...cam }, t0 = performance.now(), k = Math.log(to.s / from.s);
  const end = () => { flight = 0; flightTo = null; cam = to; draw(); done?.(); };
  if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) { end(); return; }
  const step = (now: number) => {
    const u = clamp((now - t0) / FLY_MS, 0, 1);
    if (u >= 1) { end(); return; }
    const e = u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
    const s = from.s * Math.exp(k * e);
    // The place flown to stays put on screen as it grows.
    const m = Math.abs(k) < 0.01 ? e : (1 / from.s - 1 / s) / (1 / from.s - 1 / to.s);
    cam = { s, x: from.x + (to.x - from.x) * m, y: from.y + (to.y - from.y) * m };
    draw();
    flight = requestAnimationFrame(step);
  };
  flight = requestAnimationFrame(step);
}

// ---------------------------------------------------------------- drawing

interface Fit { k: number; x: number; y: number; w: number; top: number; bottom: number }

/** Where a mountain is on screen: `k` times its real size, hanging down from its real top edge. */
function fits(): Fit[] {
  let near = Infinity;
  areas.forEach((a, i) => areas.slice(i + 1).forEach((b) => { near = Math.min(near, Math.hypot(a.mid[0] - b.mid[0], a.mid[1] - b.mid[1]) * cam.s); }));
  const least = Math.min(clamp(near * 0.85, BIG_MIN_PX, BIG_PX) * Math.max(1, cam.s / homeS) ** GROW, W() * 0.6);
  return areas.map((a) => {
    const rw = (a.box[2] - a.box[0]) * cam.s, rh = (a.box[3] - a.box[1]) * cam.s;
    const k = state.bigMountains ? Math.max(1, least / Math.max(rw, rh)) : 1;
    const x = (a.mid[0] - cam.x) * cam.s + W() / 2, y = (a.mid[1] - cam.y) * cam.s + H() / 2 + (rh * (k - 1)) / 2;
    return { k, x, y, w: Math.max(rw, rh) * k, top: y - (rh * k) / 2, bottom: y + (rh * k) / 2 };
  });
}

let homeS = Infinity;
/** The last moment of the scroll that opened this view. */
let outAt = -Infinity;
/** Still flying out after it. */
let arriving = false;
/** The view stays on the drawn land, and the nearest mountain stays on screen: there is no getting lost out there. */
function keepOneInView() {
  if (!areas.length) return;
  const hw = W() / 2 / cam.s, hh = H() / 2 / cam.s, [l, t, r, b] = RELIEF_BOX;
  cam = { ...cam, x: r - l > hw * 2 ? clamp(cam.x, l + hw, r - hw) : cam.x, y: b - t > hh * 2 ? clamp(cam.y, t + hh, b - hh) : cam.y };
  const p = uiPadding(), m = 40;
  const x0 = p.left + m, x1 = W() - p.right - m, y0 = p.top + m, y1 = H() - p.bottom - m;
  let best: P | null = null;
  for (const f of fits()) {
    const d: P = [f.x - clamp(f.x, x0, x1), f.y - clamp(f.y, y0, y1)];
    if (!best || Math.hypot(...d) < Math.hypot(...best)) best = d;
  }
  if (best) cam = { ...cam, x: cam.x + best[0] / cam.s, y: cam.y + best[1] / cam.s };
}

let queued = false;
function draw() {
  if (queued || !shown) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; if (shown) paint(); });
}

function paint() {
  const c = cv!, g = c.getContext('2d')!, r = Math.min(window.devicePixelRatio || 1, 2), w = W(), h = H();
  if (!w || !h) return;
  if (c.width !== Math.round(w * r) || c.height !== Math.round(h * r)) { c.width = Math.round(w * r); c.height = Math.round(h * r); }
  const screen = () => g.setTransform(r, 0, 0, r, 0, 0);
  const px = (p: P): P => [(p[0] - cam.x) * cam.s + w / 2, (p[1] - cam.y) * cam.s + h / 2];
  screen();
  g.globalAlpha = 1;
  g.fillStyle = '#eef1f5';
  g.fillRect(0, 0, w, h);
  g.lineCap = g.lineJoin = 'round';
  const zoom = Math.log2(cam.s / 512);
  const picture = (im: CanvasImageSource, b: Box) => { const p = px([b[0], b[1]]); g.drawImage(im, p[0], p[1], (b[2] - b[0]) * cam.s, (b[3] - b[1]) * cam.s); };
  // Close in, the wide picture is only a blur: it gives way to the mountain's own ground.
  const close = ease(zoom, 8.5, 10.5);
  if (land) { g.globalAlpha = 1 - 0.7 * close; picture(land, RELIEF_BOX); g.globalAlpha = 1; }
  if (close > 0) for (const a of areas) if (a.shade) { g.globalAlpha = close; picture(a.shade.im, a.shade.box); g.globalAlpha = 1; }
  const font = (size: number, weight: number) => { g.font = `${weight} ${size}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`; };
  const text = (s: string, x: number, y: number, size: number, weight: number, color: string, align: CanvasTextAlign = 'center') => {
    font(size, weight); g.textAlign = align; g.strokeStyle = 'rgba(255,255,255,0.95)'; g.lineWidth = 4; g.strokeText(s, x, y); g.fillStyle = color; g.fillText(s, x, y);
  };
  const taken: Box[] = [];
  const free = (b: Box) => { if (taken.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1])) return false; taken.push(b); return true; };

  if (roads) {
    const p = px(roads.mid), k = cam.s / UNIT;
    g.setTransform(r * k, 0, 0, r * k, r * p[0], r * p[1]);
    const line = (path: Path2D, color: string, width: number) => { g.strokeStyle = color; g.lineWidth = width / k; g.stroke(path); };
    g.setLineDash([4 / k, 4 / k]);
    line(roads.borders, 'rgba(75,86,106,0.4)', 1);
    g.setLineDash([]);
    const more = clamp(zoom - 5, 0, 6) * 0.5;
    line(roads.small, 'rgba(255,255,255,0.9)', 2.6 + more); line(roads.small, '#d5c8a8', 1 + more);
    line(roads.big, 'rgba(255,255,255,0.9)', 3.4 + more); line(roads.big, '#e3b565', 1.8 + more);
    screen();
  }

  const F = fits();
  areas.forEach((a, i) => {
    const f = F[i];
    if (f.x + f.w < -40 || f.x - f.w > w + 40 || f.bottom < -60 || f.top > h + 40) return;
    const k = (cam.s * f.k) / UNIT;
    g.save();
    g.setTransform(r * k, 0, 0, r * k, r * f.x, r * f.y);
    const line = (path: Path2D, color: string, width: number) => { g.strokeStyle = color; g.lineWidth = width / k; g.stroke(path); };
    if (f.w < 60 && f.k === 1) {
      // Real size from far away: a solid speck in its own shape.
      line(a.shape, '#ffffff', 4);
      g.fillStyle = '#2368e1'; g.fill(a.shape);
      line(a.shape, '#1a4fb0', 1.2);
    } else {
      const lifted = ease(f.k, 1, 2), near = ease(f.w, 60, 300);
      g.save();
      if (lifted) { g.shadowColor = `rgba(16,24,40,${0.38 * lifted})`; g.shadowBlur = 14 * r; g.shadowOffsetY = 4 * r; }
      g.fillStyle = '#ffffff'; g.fill(a.shape);
      g.restore();
      g.save();
      g.clip(a.shape);
      if (a.shade) { const b = a.shade.box; g.drawImage(a.shade.im, (b[0] - a.mid[0]) * UNIT, (b[1] - a.mid[1]) * UNIT, (b[2] - b[0]) * UNIT, (b[3] - b[1]) * UNIT); }
      g.restore();
      if (lifted) line(a.shape, `rgba(255,255,255,${lifted})`, 4);
      line(a.shape, '#7b8594', 1.2);
      // Small, runs stay inside the cutout and light, or they turn to scribble.
      if (near < 0.6) g.clip(a.shape);
      g.globalAlpha = ease(f.w, 30, 110) * (0.5 + 0.5 * near);
      const lw = 0.5 + 1.5 * near;
      if (near > 0.5) line(a.all, 'rgba(255,255,255,0.85)', lw + 2);
      for (const [color, path] of a.runs) line(path, color, lw);
      g.globalAlpha = 1;
      line(a.lifts, '#363c47', 1.1 + near);
    }
    g.restore();
  });

  /** At a mountain, your dot goes on it as drawn, however big that is. */
  const youAt = (): P => {
    const i = areas.findIndex((a) => {
      const mx = (a.box[2] - a.box[0]) * 0.1, my = (a.box[3] - a.box[1]) * 0.1;
      return you![0] > a.box[0] - mx && you![0] < a.box[2] + mx && you![1] > a.box[1] - my && you![1] < a.box[3] + my;
    });
    if (i < 0) return px(you!);
    const f = F[i], a = areas[i];
    return [f.x + (you![0] - a.mid[0]) * cam.s * f.k, f.y + (you![1] - a.mid[1]) * cam.s * f.k];
  };
  // Names over everything, then cities where there is room.
  areas.forEach((a, i) => {
    const f = F[i];
    if (f.w > w * 0.7) return;
    font(17, 700);
    const half = g.measureText(a.name).width / 2;
    taken.push([f.x - f.w / 2, f.top, f.x + f.w / 2, f.bottom], [f.x - half, f.bottom, f.x + half, f.bottom + 28]);
    text(a.name, f.x, f.bottom + 21, 17, 700, '#1b1f26');
    faces(a, f.x, f.top, g);
  });
  // City names keep clear of your dot and its "You".
  if (you) { const q = youAt(); taken.push([q[0] - 16, q[1] - 32, q[0] + 16, q[1] + 12]); }
  if (roads && zoom < 9) for (const [name, p] of roads.cities) {
    const q = px(p);
    if (q[0] < 0 || q[0] > w || q[1] < 0 || q[1] > h) continue;
    font(12, 400);
    if (!free([q[0] - 4, q[1] - 9, q[0] + 10 + g.measureText(name).width, q[1] + 9])) continue;
    g.beginPath(); g.arc(q[0], q[1], 2, 0, 7); g.fillStyle = '#687080'; g.fill();
    text(name, q[0] + 6, q[1] + 4, 12, 400, '#4a515c', 'left');
  }
  if (you) {
    const q = youAt();
    g.save(); g.shadowColor = 'rgba(0,0,0,0.3)'; g.shadowBlur = 8 * r;
    g.beginPath(); g.arc(q[0], q[1], 11, 0, 7); g.fillStyle = '#ffffff'; g.fill(); g.restore();
    g.beginPath(); g.arc(q[0], q[1], 8, 0, 7); g.fillStyle = state.me?.rider.color ?? '#2368e1'; g.fill();
    text('You', q[0], q[1] - 17, 13, 700, '#1b1f26');
  }
}

const pictures = new Map<string, HTMLImageElement>();
/** Whoever is skiing right now, on their mountain. */
function faces(a: Area, x: number, top: number, g: CanvasRenderingContext2D) {
  const on = [...state.lastSeen.values()].filter((ls) => {
    if (ls.state !== 'riding' || ls.stale || !ls.fix) return false;
    const p = world(ls.fix.lon, ls.fix.lat), m = (a.box[2] - a.box[0]) * 0.1;
    return p[0] > a.box[0] - m && p[0] < a.box[2] + m && p[1] > a.box[1] - m && p[1] < a.box[3] + m;
  }).map((ls) => state.riders.get(ls.rider_id)).filter((r) => !!r);
  on.forEach((r, i) => {
    const cx = x + (i - (on.length - 1) / 2) * 24, cy = top - 4;
    g.beginPath(); g.arc(cx, cy, 16, 0, 7); g.fillStyle = '#ffffff'; g.fill();
    g.beginPath(); g.arc(cx, cy, 14, 0, 7); g.fillStyle = r.color; g.fill();
    const src = avatarOf(r);
    let im = src ? pictures.get(src) : undefined;
    if (src && !im) { im = new Image(); im.onload = draw; im.src = src; pictures.set(src, im); }
    if (im?.complete && im.naturalWidth) { g.save(); g.clip(); g.drawImage(im, cx - 14, cy - 14, 28, 28); g.restore(); }
    else { g.fillStyle = '#ffffff'; g.font = '700 13px sans-serif'; g.textAlign = 'center'; g.fillText(r.name.slice(0, 1).toUpperCase(), cx, cy + 4.5); }
  });
}

// ---------------------------------------------------------------- fingers

function zoomBy(q: number, x: number, y: number) {
  const s = clamp(cam.s * q, Math.min(Math.max(homeS * 0.7, Math.min(homeS, Math.max(W() / (RELIEF_BOX[2] - RELIEF_BOX[0]), H() / (RELIEF_BOX[3] - RELIEF_BOX[1])))), cam.s), 512 * 2 ** 15);
  // On a mountain, the zoom holds on to it (big ones aren't drawn at their real spot).
  const F = fits(), on = F.findIndex((f) => Math.abs(x - f.x) < f.w / 2 + 24 && y > f.top - 24 && y < f.bottom + 40), was = F[on];
  const wx = cam.x + (x - W() / 2) / cam.s, wy = cam.y + (y - H() / 2) / cam.s;
  cam = { s, x: wx - (x - W() / 2) / s, y: wy - (y - H() / 2) / s };
  if (was) {
    const f = fits()[on];
    cam.x += (f.x + ((x - was.x) / was.w) * f.w - x) / s;
    cam.y += (f.y + ((y - was.y) / was.w) * f.w - y) / s;
  }
  keepOneInView();
  touched = true;
  draw();
  clearTimeout(settle);
  settle = setTimeout(zoomedIn, 180);
}
let settle: ReturnType<typeof setTimeout> | undefined;

/** Zoomed in by hand until one mountain fills the screen: its own map takes over. */
function zoomedIn() {
  if (!shown || leaving || flight || fingers.size) return;
  const i = fits().findIndex((f) => f.k < 1.05 && f.w > W() * 0.62 && Math.abs(f.x - W() / 2) < f.w * 0.3 && Math.abs((f.top + f.bottom) / 2 - H() / 2) < (f.bottom - f.top) * 0.35);
  if (i >= 0) onPick(areas[i].id);
}

/** The phone's Back, moved around by hand: to where it opened. False when already there. */
export function mountainsBack(): boolean {
  if (!shown || leaving || !touched) return false;
  touched = false;
  fly(home());
  return true;
}

const fingers = new Map<number, P>();
function hands(c: HTMLCanvasElement) {
  let moved = 0;
  /** The flight this finger stopped: a tap lets it go on. */
  let stopped: Cam | null = null;
  const at = (e: MouseEvent): P => { const b = c.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
  c.addEventListener('pointerdown', (e) => {
    if (leaving) return;
    if (e.isPrimary) stopped = flightTo;
    arriving = false;
    cancelAnimationFrame(flight); flight = 0; flightTo = null;
    try { c.setPointerCapture(e.pointerId); } catch { /* lost */ }
    if (e.isPrimary) { fingers.clear(); moved = 0; }
    fingers.set(e.pointerId, at(e));
  });
  c.addEventListener('pointermove', (e) => {
    const was = fingers.get(e.pointerId);
    if (!was || leaving) return;
    const now = at(e);
    const other = [...fingers].find(([id]) => id !== e.pointerId)?.[1];
    fingers.set(e.pointerId, now);
    if (other) {
      moved = Infinity;
      zoomBy(Math.hypot(now[0] - other[0], now[1] - other[1]) / Math.max(1, Math.hypot(was[0] - other[0], was[1] - other[1])), (now[0] + other[0]) / 2, (now[1] + other[1]) / 2);
      return;
    }
    moved += Math.hypot(now[0] - was[0], now[1] - was[1]);
    if (moved < 6) return;
    touched = true;
    cam = { ...cam, x: cam.x - (now[0] - was[0]) / cam.s, y: cam.y - (now[1] - was[1]) / cam.s };
    keepOneInView();
    draw();
  });
  const up = (e: PointerEvent) => {
    if (!fingers.delete(e.pointerId) || leaving) return;
    if (e.type !== 'pointerup' || moved >= 6) { if (!fingers.size) zoomedIn(); return; }
    const p = at(e);
    const hit = () => fits().map((f, i) => ({ i, d: Math.hypot(f.x - p[0], (f.top + f.bottom + 28) / 2 - p[1]), r: Math.max(44, f.w / 2 + 16) })).filter((h) => h.d < h.r).sort((a, b) => a.d - b.d)[0];
    let best = hit();
    // Tapped while still flying out: where the mountain is about to be counts too.
    if (!best && stopped) { const here = cam; cam = stopped; best = hit(); cam = here; }
    if (best) onPick(areas[best.i].id);
    else if (stopped) fly(stopped);
  };
  c.addEventListener('pointerup', up);
  c.addEventListener('pointercancel', up);
  c.addEventListener('wheel', (e) => { e.preventDefault();
    // The scroll that brought us out here runs on for a moment: it isn't meant for this map.
    const now = performance.now(), same = arriving || now - outAt < 300;
    if (same) { outAt = now; return; }
    if (!leaving) zoomBy(Math.exp(-e.deltaY * 0.004), ...at(e)); }, { passive: false });
}

/** The same mountains as buttons, for screen readers and keyboards. */
function names() {
  list?.replaceChildren(...areas.map((a) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = a.name; b.onclick = () => onPick(a.id);
    return b;
  }));
}

// ---------------------------------------------------------------- in and out

/** The resort's own map is zoomed out until its mountain is small on screen. */
function small(): boolean {
  if (!resortBounds) return false;
  const a = world(resortBounds.getWest(), resortBounds.getNorth()), b = world(resortBounds.getEast(), resortBounds.getSouth());
  return Math.max(b[0] - a[0], b[1] - a[1]) * 512 * 2 ** map.getZoom() < Math.min(map.getContainer().clientWidth, map.getContainer().clientHeight) * OUT_SHARE;
}

export function installMountains(pick: (id: string) => void, zoomedOut: () => void) {
  onPick = pick;
  cv = document.createElement('canvas');
  cv.className = 'mountains';
  cv.hidden = true;
  list = document.createElement('nav');
  list.className = 'mountains-list';
  list.setAttribute('aria-label', 'Mountains');
  list.hidden = true;
  map.getContainer().append(cv, list);
  hands(cv);
  window.addEventListener('resize', () => { if (shown && !leaving && !touched) cam = home(); draw(); });
  map.on('zoomend', (e) => { if ((e as { originalEvent?: Event }).originalEvent && !state.mountains && small()) { zoomedOut(); if (state.mountains) { outAt = performance.now(); arriving = true; } } });
}

let drawnBig = true;
/** Called on every change: opens, closes and redraws the mountains to match the state. */
export function drawMountains() {
  if (!cv) return;
  if (state.mountains && (!shown || leaving)) enter();
  else if (!state.mountains && shown && !leaving) void leave();
  if (!state.mountains) return;
  void loadAreas();
  if (drawnBig !== state.bigMountains) { drawnBig = state.bigMountains; if (!touched) cam = home(); }
  draw();
}

let looks = 0;
/** Your own dot; the view makes room for it, unless you've moved the map. */
async function findYou() {
  const look = ++looks, t0 = performance.now();
  const p = (await viewerPosition()) ?? (await appPlace());
  if (look !== looks) return;
  const was = you;
  you = p ? world(p.lon, p.lat) : null;
  // Nothing new to make room for: the view stays put.
  if (was === you || (was && you && Math.hypot(was[0] - you[0], was[1] - you[1]) < 1e-6)) { draw(); return; }
  if (shown && !leaving && !touched && !flight && !outSoon) {
    // A late answer glides, so the map never jumps under a finger.
    if (areas.length && performance.now() - t0 > 400) fly(home());
    else cam = home();
  }
  draw();
}
// Back in Hesh, maybe somewhere else by now.
document.addEventListener('visibilitychange', () => { if (!document.hidden && shown && !leaving) void findYou(); });

/** About to fly out from a resort's map. */
let outSoon: object | null = null;
function enter() {
  const fromResort = !!resortBounds;
  leaving = 0;
  shown = true;
  touched = false;
  cv!.hidden = list!.hidden = false;
  cv!.style.opacity = '1';
  void loadBackdrop();
  void findYou();
  if (fromResort && areas.length) {
    const m = map.getCenter(), p = world(m.lng, m.lat);
    cam = { x: p[0], y: p[1], s: 512 * 2 ** map.getZoom() };
    // Once the bottom card has changed to this view's: home is framed clear of it.
    const mine = (outSoon = {});
    setTimeout(() => { if (outSoon !== mine) return; outSoon = null; if (shown && !leaving && !touched) fly(home(), () => { arriving = false; outAt = performance.now(); }); else arriving = false; }, 90);
  } else { cam = home(); arriving = false; }
  draw();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Into the resort just opened: fly there while its map loads, then hand over at the same spot. */
async function leave() {
  outSoon = null;
  arriving = false;
  const run = (leaving = performance.now());
  const id = state.trip?.resort.id ?? state.lookResort;
  const a = areas.find((x) => x.id === id);
  if (a) await new Promise<void>((done) => fly(framed(a.box, 4), done));
  while (leaving === run && !(areaResort() === id && resortBounds) && performance.now() - run < WAIT_MS) await sleep(60);
  if (leaving !== run) return;
  const settle = a ? revealFrom(lonLat(cam.x, cam.y), Math.log2(cam.s / 512)) : null;
  await sleep(settle ? 250 : 0);
  if (leaving !== run) return;
  cv!.style.opacity = '0';
  settle?.();
  await sleep(350);
  if (leaving !== run) return;
  leaving = 0;
  shown = false;
  cv!.hidden = list!.hidden = true;
}
