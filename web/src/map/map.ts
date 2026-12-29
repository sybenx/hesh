import maplibregl, { type LngLatBoundsLike, type GeoJSONSource, type Map as MLMap } from 'maplibre-gl';
import { addTown, removeTown, showBuildings3d } from './town';
import { clearArea, setArea } from '../area';
import { Protocol } from 'pmtiles';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { ResortPackage } from '../api';
import { absUrl } from '../api';
import { changed, state, update } from '../store';
import { arrowImages, baseStyle } from './style';
import { addContours, addTrees, applyLook, remember3d, removeTrees, resetContours, treeImage } from './snow';
import { clearBase, redrawBase, setBase } from './status';
import { type Facing, orientTrails, savedFacing, saveFacing, uphillAt } from './facing';
import { loadAccess } from './trails';
import { clearCables, showCables, TERRAIN_EXAGGERATION } from './cables';
import { keepGroundInStep, speedUpTerrain } from './terrainSpeed';

let protocolAdded = false;
export let map: MLMap;
// Set once at the first 'load'. map.loaded() and isStyleLoaded() go false again
// whenever tiles are loading (contours, say), and 'load' never fires twice.
let styleReady: Promise<void> | null = null;

/** Where the map's lettering is served. */
export const glyphsUrl = () => new URL(import.meta.env.BASE_URL + 'glyphs/{fontstack}/{range}.pbf', location.origin).href
  .replace('%7Bfontstack%7D', '{fontstack}').replace('%7Brange%7D', '{range}');

export function createMap(container: HTMLElement): MLMap {
  if (!protocolAdded) {
    const protocol = new Protocol();
    maplibregl.addProtocol('pmtiles', protocol.tile);
    protocolAdded = true;
  }
  map = new maplibregl.Map({
    container,
    style: baseStyle(glyphsUrl()),
    center: [0, 20],
    zoom: 1.5,
    attributionControl: false,
    maxPitch: 75,
    pitchWithRotate: true,
    fadeDuration: 150,
    // Sharper than 2x is hard to see on a map but costs the phone's GPU a lot
    // (a 2.6x screen draws 70% more pixels than at 2x).
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
  });
  const m = map;
  speedUpTerrain(map);
  keepGroundInStep(map);
  // The woods stipple goes in before any data: adding an image later reloads
  // every tile that might use images, and a reload landing while new runs are
  // still parsing leaves MapLibre unable to query them.
  styleReady = new Promise((r) => (m.loaded() ? r() : m.once('load', () => { treeImage(m); arrowImages(m); r(); })));
  map.touchZoomRotate.enableRotation();
  // Using the map (a pan, a zoom, a tap on it or on a rider or photo) folds
  // the history away; the time stays where it was.
  const fold = () => { if (state.history) update({ history: false }); };
  container.addEventListener('pointerdown', fold, true);
  container.addEventListener('wheel', fold, { capture: true, passive: true });
  watchHand(container);
  map.on('movestart', (e) => { if ((e as { originalEvent?: Event }).originalEvent) { userMoved = true; userMoves++; touchedAt = performance.now(); } });
  map.on('move', (e) => { if ((e as { originalEvent?: Event }).originalEvent) touchedAt = performance.now(); });
  // 3D on but the map laid flat: MapLibre draws every label on the 3D ground
  // too big (about 1.3x on Vail's town streets at zoom 16, even looking
  // straight down), and flat there is nothing 3D to see. So the ground comes
  // off while the map is flat and goes back as soon as it tilts. 3D itself
  // (hasTerrain, the 3D switch) stays on.
  map.on('pitchstart', () => groundForPitch(true));
  map.on('moveend', () => groundForPitch(false));
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
  (window as unknown as { corduroyMap: MLMap }).corduroyMap = map; // handy for debugging and tests
  return map;
}

export function whenLoaded(): Promise<void> {
  return styleReady ?? Promise.resolve();
}

type FC = GeoJSON.FeatureCollection;
const emptyFC = (): FC => ({ type: 'FeatureCollection', features: [] });

/** A package GeoJSON file. Network trouble throws (the caller retries); a missing file is empty. */
async function fetchGeo(url: string): Promise<FC> {
  const res = await fetch(absUrl(url));
  if (res.status === 404) return emptyFC();
  if (!res.ok) throw new Error(`package file ${res.status}`);
  let g: { type?: string } | null;
  try { g = await res.json(); } catch { return emptyFC(); }
  if (g?.type === 'FeatureCollection') return g as FC;
  if (g?.type === 'Feature') return { type: 'FeatureCollection', features: [g as GeoJSON.Feature] };
  if (g?.type) return { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: g as GeoJSON.Geometry }] };
  return emptyFC();
}

export let resortBounds: maplibregl.LngLatBounds | null = null;
let overviewBounds: maplibregl.LngLatBounds | null = null;
/** 3D terrain is on (the package has heights and 3D is wanted). */
export let hasTerrain = false;
/** The package has heights, so 3D and contours are possible. */
export let terrainAvailable = false;
let userMoved = false;
/** Counts the viewer's own moves (drags, pinches, turns). */
let userMoves = 0;
let touchedAt = -Infinity;
/** The camera is following riders (map/follow.ts): framing the resort would undo it. */
const followingSomeone = () => state.following && state.followIds.length > 0;
/** Set by map/follow.ts: frame the followed riders again (after the map turned or tilted). */
export const follow = { again: () => {} };
/** The viewer has moved the map since the resort opened. */
export const viewerMoved = () => userMoved;
/** How many times the viewer has moved the map since the page opened. */
export const viewerMoveCount = () => userMoves;
/** When the viewer last moved the map by hand (performance.now ms), or -Infinity. */
export const viewerTouchedAt = () => touchedAt;
/** Fingers (or a pressed mouse button) on the map now: which, and which press of it. */
const down = new Map<number, number>();
let presses = 0;
/**
 * The viewer has a finger on the map. The app doesn't move the camera then:
 * MapLibre drops the finger's whole gesture on any camera move, so a drag would
 * do nothing when a rider's new position came in just before it got going.
 */
export const handOnMap = () => down.size > 0;

function watchHand(container: HTMLElement) {
  container.addEventListener('pointerdown', (e) => {
    if (e.isPrimary) down.clear();
    down.set(e.pointerId, ++presses);
  }, true);
  // Lifted, two frames later: MapLibre acts on a quick flick in the frame after it.
  const up = (e: PointerEvent) => {
    const press = down.get(e.pointerId);
    if (press === undefined) return;
    requestAnimationFrame(() => requestAnimationFrame(() => { if (down.get(e.pointerId) === press) down.delete(e.pointerId); }));
  };
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  // A tap is no drag: what it opens or follows may move the map at once.
  container.addEventListener('click', () => down.clear(), true);
  window.addEventListener('blur', () => down.clear());
}

/** Which way the shown resort faces (null: north up), and the run and lift points the overview frames. */
let facing: Facing | null = null;
let contentPts: [number, number][] = [];
/** What the camera was last put on by the app: the whole resort, or one spot (you). */
let held: 'overview' | 'spot' = 'overview';

function boundsOf(fc: FC): maplibregl.LngLatBounds | null {
  const b = new maplibregl.LngLatBounds();
  let any = false;
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && typeof c[0] === 'number') { b.extend(c as [number, number]); any = true; }
    else if (Array.isArray(c)) c.forEach(walk);
  };
  for (const f of fc.features) if (f.geometry && 'coordinates' in f.geometry) walk(f.geometry.coordinates);
  return any ? b : null;
}

type PackageFile = ResortPackage['files']['boundary'];

/** Tile size and zoom range from the manifest; real packages use 512 px tiles. */
function tileOpts(file: PackageFile) {
  return {
    tileSize: file.tile_size ?? 512,
    ...(file.minzoom != null ? { minzoom: file.minzoom } : {}),
    ...(file.maxzoom != null ? { maxzoom: file.maxzoom } : {}),
  };
}

let showing = 0;
let onTerrainData: ((e: maplibregl.MapSourceDataEvent) => void) | null = null;

/** Take the shown resort off the map (another trip, or no trip at all). */
export function clearResort() {
  showing++;
  if (onTerrainData) { map.off('sourcedata', onTerrainData); onTerrainData = null; }
  if (hasTerrain || map.getTerrain()) map.setTerrain(null);
  for (const id of ['contours-label', 'contours', 'hillshade', 'imagery']) if (map.getLayer(id)) map.removeLayer(id);
  for (const id of ['contours', 'terrain', 'imagery']) if (map.getSource(id)) map.removeSource(id);
  resetContours();
  removeTrees(map);
  removeTown(map);
  clearCables(map);
  clearBase();
  hasTerrain = false;
  terrainAvailable = false;
  map.setPaintProperty('boundary-fill', 'fill-opacity', 1);
  clearArea();
  map.setPaintProperty('bg', 'background-color', '#e8eaed');
  const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  for (const id of ['boundary', 'runs', 'lifts', 'stations']) (map.getSource(id) as GeoJSONSource | undefined)?.setData(empty);
  resortBounds = null;
  overviewBounds = null;
  facing = null;
  contentPts = [];
  held = 'overview';
  changed();
}

function turnTerrainOn() {
  map.setTerrain({ source: 'terrain', exaggeration: TERRAIN_EXAGGERATION });
  showBuildings3d(map, true);
  map.setSky({ 'sky-color': '#cfe0f3', 'horizon-color': '#eef3f8', 'fog-color': '#eef1f5', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.85, 'atmosphere-blend': 0.6 });
  hasTerrain = true;
  changed();
}

/** Below this tilt the map counts as flat: no 3D ground under it (see createMap). */
const FLAT_PITCH = 8;

/** With 3D on: the ground under the map while it is tilted (or starting to tilt), none while flat. */
function groundForPitch(tilting: boolean) {
  if (!hasTerrain || !map.getSource('terrain')) return;
  const want = tilting || map.getPitch() >= FLAT_PITCH;
  if (want && !map.getTerrain()) map.setTerrain({ source: 'terrain', exaggeration: TERRAIN_EXAGGERATION });
  else if (!want && map.getTerrain()) map.setTerrain(null);
  // Buildings stand up with the ground, and lie down with it.
  showBuildings3d(map, want);
}

/** 3D on or off, remembered on this device. Off is a flat map (still shaded). */
export function set3d(on: boolean) {
  remember3d(on);
  if (!terrainAvailable || !map.getSource('terrain')) return;
  if (on && !hasTerrain) {
    const go = () => { turnTerrainOn(); map.easeTo({ pitch: 55, duration: 700, freezeElevation: true }); };
    if (map.isSourceLoaded('terrain')) go();
    else map.once('idle', go);
  } else if (!on && hasTerrain) {
    map.setTerrain(null);
    showBuildings3d(map, false);
    hasTerrain = false;
    changed();
    map.easeTo({ pitch: 0, duration: 600 });
  }
}

export async function showResort(pkg: ResortPackage) {
  await whenLoaded();
  const [boundary, runs, lifts, trees] = await Promise.all([
    fetchGeo(pkg.files.boundary.url),
    fetchGeo(pkg.files.runs.url),
    fetchGeo(pkg.files.lifts.url),
    // Optional, and only decoration: a failed load leaves the woods out.
    pkg.files.trees ? fetchGeo(pkg.files.trees.url).catch(() => null) : Promise.resolve(null),
  ]);
  // Switching resorts: drop the old one's terrain and imagery first.
  if (resortBounds) clearResort();
  const gen = ++showing;
  (map.getSource('boundary') as GeoJSONSource).setData(boundary);
  setArea(pkg.resort.id, boundary);
  // With the run status already drawn in when it came first.
  const shown = setBase(pkg.resort.id, runs, lifts);
  void loadAccess(pkg);
  (map.getSource('runs') as GeoJSONSource).setData(shown.runs);
  (map.getSource('lifts') as GeoJSONSource).setData(shown.lifts);
  const stations: GeoJSON.Feature[] = [];
  for (const f of lifts.features) {
    if (f.geometry?.type === 'LineString' && f.geometry.coordinates.length > 1) {
      const c = f.geometry.coordinates;
      stations.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c[0] } });
      stations.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c[c.length - 1] } });
    }
  }
  (map.getSource('stations') as GeoJSONSource).setData({ type: 'FeatureCollection', features: stations });

  if (pkg.files.imagery) {
    const im = pkg.files.imagery;
    map.addSource('imagery', { type: 'raster', url: 'pmtiles://' + absUrl(im.url), ...tileOpts(im) });
    map.addLayer({ id: 'imagery', type: 'raster', source: 'imagery', paint: { 'raster-saturation': -0.15, 'raster-contrast': 0.05, 'raster-fade-duration': 150 } }, 'boundary-fill');
    map.setPaintProperty('boundary-fill', 'fill-opacity', 0);
    map.setPaintProperty('bg', 'background-color', '#d9dcd6');
  }
  if (pkg.files.terrain) {
    const dem = pkg.files.terrain;
    const url = 'pmtiles://' + absUrl(dem.url);
    // One elevation source feeds the hillshade and, once its tiles are in,
    // the 3D terrain. Turning 3D on before the heights arrive leaves the
    // camera at sea level, under the mountain.
    map.addSource('terrain', { type: 'raster-dem', url, encoding: dem.encoding ?? 'mapbox', ...tileOpts(dem) });
    map.addLayer({
      id: 'hillshade', type: 'hillshade', source: 'terrain',
      paint: {
        'hillshade-exaggeration': pkg.files.imagery ? 0.2 : 0.45,
        'hillshade-shadow-color': '#4a5466',
        'hillshade-highlight-color': '#ffffff',
        'hillshade-accent-color': '#8090a8',
      },
    }, 'boundary-glow');
    // Contour lines for the Snow look, from the same elevation tiles.
    addContours(map, absUrl(dem.url), dem.encoding ?? 'mapbox', dem.maxzoom ?? 14);
    // Lifts strung in the air for 3D, from the same heights.
    void showCables(map, lifts.features);
    terrainAvailable = true;
    const enable3d = () => {
      if (gen !== showing) return;
      if (hasTerrain || !map.isSourceLoaded('terrain')) return;
      map.off('sourcedata', onData);
      onTerrainData = null;
      if (!state.want3d) { changed(); return; }
      turnTerrainOn();
      // Tilt into 3D once the heights under the camera are in, unless the
      // viewer has already moved the map. Over one spot (you), just tilt.
      map.once('idle', () => {
        if (userMoved || gen !== showing) return;
        if (followingSomeone()) { map.easeTo({ pitch: 55, duration: 700, freezeElevation: true }); map.once('moveend', () => follow.again()); return; }
        if (cameraOwner) cameraOwner();
        else if (held === 'spot') { if (hasTerrain) map.easeTo({ pitch: 55, duration: 700, freezeElevation: true }); }
        else fitResort(true);
      });
    };
    const onData = (e: maplibregl.MapSourceDataEvent) => { if (e.sourceId === 'terrain') enable3d(); };
    onTerrainData = onData;
    map.on('sourcedata', onData);
  }

  // Woods (optional file): drawn in the Snow look only.
  if (trees?.features.length) addTrees(map, trees);
  // Town around the resort (0.9.5, optional): streets, shops, lodging, names.
  if (pkg.files.town) addTown(map, absUrl(pkg.files.town.url), pkg.files.town.minzoom ?? 11, pkg.files.town.maxzoom ?? 15);
  applyLook(map, pkg);
  resortBounds = boundsOf(boundary) ?? new maplibregl.LngLatBounds(pkg.bbox.slice(0, 2) as [number, number], pkg.bbox.slice(2, 4) as [number, number]);
  // The overview frames the runs and lifts (what people look at), not the
  // whole boundary with its empty edges.
  const content = boundsOf({ type: 'FeatureCollection', features: [...runs.features, ...lifts.features] });
  overviewBounds = content;
  contentPts = pointsOf([...runs.features, ...lifts.features]);
  // Which way is downhill: runs and lifts turned to point the right way (the
  // Trail map's arrows), and the way the resort faces for the default view.
  // Known from the last visit when the package hasn't changed.
  facing = pkg.files.terrain ? savedFacing(pkg.resort.id, pkg.resort.package_version) : null;
  if (pkg.files.terrain) {
    const before = facing?.bearing ?? null;
    orientTrails(runs, lifts).then((f) => {
      if (gen !== showing) return;
      redrawBase(map, pkg.resort.id);
      facing = f;
      saveFacing(pkg.resort.id, pkg.resort.package_version, f);
      // First visit: turn to face up the mountain, unless the viewer moved.
      if (userMoved || (f?.bearing ?? null) === before) return;
      if (cameraOwner) { map.setBearing(f?.bearing ?? map.getBearing()); cameraOwner(); return; }
      // Following someone: turn to face up the mountain around them instead.
      // Not while the replay plays: the camera never turns mid-run.
      if (followingSomeone()) { if (f && !state.playing) { map.easeTo({ bearing: f.bearing, duration: 700, freezeElevation: true }); map.once('moveend', () => follow.again()); } return; }
      if (held === 'overview') fitResort(true);
    }).catch((e) => console.warn('heights', e));
  }
  // Already following someone by the time it's all in: they stay in view.
  if (!followingSomeone()) fitResort(gen > 1);
}

/** The TV's show frames each beat itself: when the 3D heights or the mountain's facing come in late, it frames again instead. */
let cameraOwner: (() => void) | null = null;
export function ownCamera(fn: (() => void) | null) { cameraOwner = fn; }

/** Every coordinate of these features (the overview frames them). */
function pointsOf(features: GeoJSON.Feature[]): [number, number][] {
  const out: [number, number][] = [];
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && typeof c[0] === 'number') out.push([c[0], c[1] as number]);
    else if (Array.isArray(c)) c.forEach(walk);
  };
  for (const f of features) if (f.geometry && 'coordinates' in f.geometry) walk(f.geometry.coordinates);
  return out;
}

/** Once the day's tracks arrive, frame them if the viewer hasn't moved the map. */
export function refitIfUntouched() {
  if (!userMoved && !overviewBounds && !followingSomeone()) fitResort(true);
}

/** Room the floating UI takes, so fitted things are not hidden under it. */
export function uiPadding() {
  const css = getComputedStyle(document.documentElement);
  const top = parseFloat(css.getPropertyValue('--ui-top')) || 72;
  const bottom = parseFloat(css.getPropertyValue('--ui-bottom')) || 120;
  // The TV view has no panels.
  const wide = window.innerWidth >= 900 && !state.tv;
  // On wide screens the panels sit on the left.
  const left = wide ? 440 : 10;
  return { top: top + 12, bottom: (wide ? 0 : bottom) + 12, left, right: wide ? 80 : 10 };
}

export function fitResort(animate = true) {
  held = 'overview';
  // Looking up the mountain, from its base, when the heights say which way
  // that is: the runs and lifts framed at that bearing.
  if (overviewBounds && facing && contentPts.length > 1) {
    fitRotated(contentPts, facing.bearing, { pitch: hasTerrain ? 50 : 0, duration: animate ? 900 : 0, maxZoom: 16 });
    return;
  }
  // Runs and lifts when the package has them; otherwise where people rode
  // today (a test area); otherwise the whole boundary.
  let all = overviewBounds;
  if (!all) {
    const t = new maplibregl.LngLatBounds();
    let n = 0;
    for (const tr of state.tracks.values()) for (let i = 0; i < tr.t.length; i += 20) { t.extend([tr.lon[i], tr.lat[i]]); n++; }
    all = n > 1 ? t : resortBounds;
  }
  if (!all) return;
  map.fitBounds(all as LngLatBoundsLike, {
    padding: uiPadding(),
    pitch: hasTerrain ? 50 : 0,
    bearing: 0,
    duration: animate ? 900 : 0,
    maxZoom: 16,
    freezeElevation: true,
  });
}

/**
 * Take over from the all-mountains map (map/mountains.ts) at the spot it
 * stopped: flat, north up. The returned call turns and tilts to the usual
 * view. Null when the camera already has somewhere better to be.
 */
export function revealFrom(center: [number, number], zoom: number): (() => void) | null {
  if (followingSomeone() || held === 'spot' || cameraOwner) return null;
  map.jumpTo({ center, zoom, bearing: 0, pitch: 0 });
  const gen = showing, moves = userMoves;
  const mine = () => gen === showing && !!resortBounds && held !== 'spot' && !followingSomeone() && !cameraOwner && !handOnMap() && userMoves === moves;
  return () => {
    if (!mine()) return;
    fitResort(true);
    // The heights under the new view come in after the camera has aimed, and
    // move it when they do: aim once more when they are all there.
    map.once('moveend', () => map.once('idle', () => { if (mine() && held === 'overview') fitResort(true); }));
  };
}

/** `margin`: extra room on every side, in px, so dots and their labels sit clear of the edges. */
export function fitPoints(points: [number, number][], margin = 0, maxZoom = 16) {
  if (!points.length) return;
  if (points.length === 1) {
    focusOn(points[0][0], points[0][1], Math.min(15, maxZoom), 800);
    return;
  }
  fitRotated(points, map.getBearing(), { maxZoom, duration: 900, margin });
}

/**
 * Frame points with the map turned to `bearing`, clear of the floating UI.
 * fitBounds can only frame a north-up box, which at other bearings leaves
 * the content small; this frames the points themselves.
 */
export function fitRotated(points: [number, number][], bearing: number, o: { maxZoom: number; duration: number; pitch?: number; margin?: number; pad?: Pad }) {
  const f = frameRotated(points, bearing, o.maxZoom, undefined, o.margin, o.pad);
  if (!f) return;
  map.easeTo({ center: f.center, zoom: f.zoom, bearing, ...(o.pitch != null ? { pitch: o.pitch } : {}), duration: o.duration, freezeElevation: true });
}

/** Where fitRotated would put the camera, and at what zoom, without moving it. */
type Pad = { top: number; bottom: number; left: number; right: number };

/** `pad`: the room to leave on each side, in place of the floating UI's (the TV's cards). */
export function frameRotated(points: [number, number][], bearing: number, maxZoom: number, zoomAt?: (fit: number) => number, margin = 0, padding?: Pad): { center: maplibregl.LngLat; zoom: number } | null {
  const ui = padding ?? uiPadding();
  const pad = { top: ui.top + margin, bottom: ui.bottom + margin, left: ui.left + margin, right: ui.right + margin };
  const c = map.getContainer();
  const availW = c.clientWidth - pad.left - pad.right, availH = c.clientHeight - pad.top - pad.bottom;
  const b = (bearing * Math.PI) / 180;
  const cos = Math.cos(-b), sin = Math.sin(-b);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) {
    const m = maplibregl.MercatorCoordinate.fromLngLat(p);
    const x = m.x * cos - m.y * sin, y = m.x * sin + m.y * cos;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (!(availW > 0 && availH > 0 && x1 >= x0)) return null;
  // World size is 512 px at zoom 0.
  const fit = Math.min(availW / Math.max((x1 - x0) * 512, 1e-9), availH / Math.max((y1 - y0) * 512, 1e-9));
  const zoom = zoomAt ? zoomAt(Math.log2(fit)) : Math.min(Math.log2(fit), maxZoom);
  const scale = 512 * 2 ** zoom;
  // The middle, turned back, then moved so it sits in the middle of the free area.
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  const cx = mx * Math.cos(b) - my * Math.sin(b), cy = mx * Math.sin(b) + my * Math.cos(b);
  const ox = (pad.left - pad.right) / 2, oy = (pad.top - pad.bottom) / 2;
  const rx = ox * Math.cos(b) - oy * Math.sin(b), ry = ox * Math.sin(b) + oy * Math.cos(b);
  return { center: new maplibregl.MercatorCoordinate(cx - rx / scale, cy - ry / scale).toLngLat(), zoom };
}

/** Near the shown resort (inside its boundary's box, give or take 300 m). */
export function atResort(lon: number, lat: number): boolean {
  if (!resortBounds) return false;
  const dLat = 300 / 111_320, dLon = dLat / Math.cos((lat * Math.PI) / 180);
  return lon >= resortBounds.getWest() - dLon && lon <= resortBounds.getEast() + dLon
    && lat >= resortBounds.getSouth() - dLat && lat <= resortBounds.getNorth() + dLat;
}

/** The map shows somewhere far from the resort (the drive home): over 15 km past it. */
export function farFromResort(): boolean {
  if (!resortBounds) return false;
  const c = map.getCenter();
  const dLat = 15_000 / 111_320, dLon = dLat / Math.cos((c.lat * Math.PI) / 180);
  return c.lng < resortBounds.getWest() - dLon || c.lng > resortBounds.getEast() + dLon
    || c.lat < resortBounds.getSouth() - dLat || c.lat > resortBounds.getNorth() + dLat;
}

/**
 * Center on a spot at the resort (you) and look up the slope there: the fall
 * line from the heights under it, else the way the whole resort faces. The
 * pitch stays as it is (3D stays tilted).
 */
export async function lookUphillFrom(lon: number, lat: number, minZoom: number) {
  held = 'spot';
  const gen = showing;
  // There at once (facing the way the resort does), then turned up the
  // slope once its heights are in, unless the viewer has moved the map.
  // The turn may cut the first move short, so both aim for the same zoom.
  const moves = userMoves;
  const zoom = Math.max(map.getZoom(), minZoom);
  focusOn(lon, lat, zoom, 800, facing?.bearing ?? undefined);
  const up = await uphillAt(lon, lat);
  if (gen !== showing || up == null || held !== 'spot' || userMoves !== moves || handOnMap()) return;
  focusOn(lon, lat, zoom, 700, up);
}

/** Center on a spot, keeping it clear of the floating UI. */
export function focusOn(lon: number, lat: number, minZoom?: number, duration = 700, bearing?: number) {
  // An offset rather than camera padding, which would stick to the map.
  // freezeElevation on every camera move: without it MapLibre leaves the
  // ground height frozen after an ease, and with 3D terrain the next move
  // can put the camera under the mountain.
  const p = uiPadding();
  // Frozen at the height the move sets off from, though, a spot higher up the
  // mountain lands under the top bar or off the screen, and a lower one behind
  // the cards. So the frozen height is brought to the spot's own on the way.
  map.stop();
  const from = map.transform.elevation;
  const climb = (k: number) => {
    const to = map.queryTerrainElevation([lon, lat]);
    if (to != null) cameraInMove()?.setElevation(from + (to - from) * k);
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) duration = 0;
  // A move that takes no time never asks for its easing.
  if (!duration) climb(1);
  map.easeTo({
    center: [lon, lat], zoom: minZoom ? Math.max(map.getZoom(), minZoom) : undefined, ...(bearing != null ? { bearing } : {}),
    offset: [(p.left - p.right) / 2, (p.top - p.bottom) / 2], duration, freezeElevation: true,
    // Called once a frame, just before MapLibre places the camera.
    easing: (t) => { const k = 1 - (1 - t) ** 3; climb(k); return k; },
  });
}

/** The camera a move is working on: MapLibre 5.24's own (pinned version), a copy of the shown one until it is drawn. */
function cameraInMove() {
  return (map as unknown as { _getTransformForUpdate?: () => { setElevation(m: number): void } })._getTransformForUpdate?.();
}
